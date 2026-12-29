// The dashboard's PURE client logic — the testable seam the thin DOM wiring
// (`app.js`) delegates to. NO DOM, NO fetch, NO Node deps: just form -> request
// spec and response/status parsing. The browser glue turns a `RequestSpec`
// into a real `fetch`; here we only build and parse, so every rule is unit
// tested without a browser. Errors are typed `ClientError`s so the glue can
// surface them uniformly.
//
// Its runtime imports are `client-kit.ts`, the pure leaf of request and
// narrowing primitives it shares with the user-management modules, and
// `model-choice.ts`, the pure leaf that picks a default model; every other
// import is type-only and disappears.

import { JSON_HEADERS, get, num, numOrNull, queryString, str, strOrNull, strings } from './client-kit.js';
import { CLIENT_DIALECTS, type ModelCandidate } from './model-choice.js';
export type { CatalogueModelChange, CatalogueRouterChange, CatalogueRouterRow, CatalogueUpgradeReport } from './catalogue-report.js';
export { CATALOGUE_REQUEST_HANDLING_ONLY, catalogueChangeCounts, catalogueChangeLine, foldCatalogueChanges, parseCatalogueModelChanges, parseCatalogueReports } from './catalogue-report.js';

// Type-only import of the frozen DASH0 observability read contracts (erased by
// tsc under verbatimModuleSyntax, so the served client.js carries no runtime
// dependency on the sibling module). These pin the wire shapes the parsers below
// narrow `unknown` JSON into.
import type {
  AttributedUsageRollupRow,
  AttributedUsageScopeSummary,
  AttributionDirectoryView,
  AttributionEntityRef,
  AttributionEntityState,
  CallSummary,
  MoneyMode,
  Priced,
  RequestSummary,
  SpanDetail,
  SpanError,
  SpanPrincipalKind,
  StoreState,
  StoreStatus,
  TokenTotals,
  TraceDetail,
  TraceEventDetail,
  TraceScopeSummary,
  TraceSummary,
  UsageCoverage,
  UsageGroupBy,
  UsageRollupRow,
  UsageScopeSummary,
  UsageSeries,
  UsageSeriesBucketPoint,
  UsageSeriesInterval,
  UsageSeriesPoint,
  UsageSeriesRank,
  UsageSeriesResponse,
  UsageWindow,
} from './observability-dto.js';

// Type-only import of the control-event contract (a SEPARATE plane from the
// observability read DTOs — audit/operational journal, never inference traces).
// Erased by tsc, so the served client.js carries no runtime dependency.
import type {
  ControlEvent,
  ControlEventResource,
  ControlEventRevisions,
  ControlExporterStatus,
  ControlJournalStatus,
  ControlQueueStatus,
  ControlStatus,
  ControlWriterStatus,
} from './control-events-dto.js';

// Browser-local error for client-side validation/parse failures. Mirrors the
// shape the DOM glue surfaces (`err.message`); kept here so the served module
// has no cross-module runtime dependency.
export class ClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClientError';
  }
}

// Arrays pass, unlike the user-management modules' `isObject`.
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export type RequestMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

// A transport-agnostic description of an HTTP request. The DOM glue maps this
// onto `fetch(url, { method, headers, body })`.
export interface RequestSpec {
  readonly url: string;
  readonly method: RequestMethod;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  /**
   * A change the gateway takes only from a person's signed-in session: no
   * key, the master key included, can make it, so it is never handed out as
   * a script ("Copy as curl").
   */
  readonly sessionOnly?: true;
}

/**
 * What the operator can choose when creating a virtual key — POLICY ONLY.
 *
 * There is deliberately no `key` field. The server mints the credential and
 * REFUSES a body carrying `key` or `verifier` with a 400, so a
 * form field for it could only ever produce a rejected request or a false sense
 * that the operator had set a credential they had not.
 */
export interface VirtualKeyForm {
  readonly allowedModels?: ReadonlyArray<string>;
}

// --- control-plane request builders ----------------------------------------

export function statusRequest(): RequestSpec {
  return get('/control/status');
}

/** Serving discovery, not the operator inventory (which includes disabled rows). */
export function listModelsRequest(): RequestSpec {
  return get('/v1/models');
}

/** Compiled-mode operator inventory; unlike legacy providers this retains protocol identity. */
export function listCompiledGroupsRequest(): RequestSpec {
  return get('/v1/compiled/groups');
}

export function setCompiledGroupEnabledRequest(groupId: string, enabled: boolean): RequestSpec {
  return { url: `/control/compiled/groups/${encodeURIComponent(required(groupId, 'groupId'))}`, method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify({ enabled }) };
}

/**
 * The gateway's editable address table. Only a gateway that keeps admin
 * configuration answers it, so a 404 means editing is not available here.
 */
export function compiledAddressesRequest(): RequestSpec {
  return get('/control/compiled/addresses');
}

/** Toggles for one reviewed Group, at every address it serves. */
export function editCompiledSourceRequest(
  groupId: string,
  patch: { readonly enabled?: boolean; readonly listed?: boolean; readonly routing?: CompiledSourceRouting | null },
): RequestSpec {
  const body = {
    ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
    ...(patch.listed === undefined ? {} : { listed: patch.listed }),
    // Null restores the catalogue's routing.
    ...(patch.routing === undefined ? {} : { routing: patch.routing }),
  };
  if (Object.keys(body).length === 0) throw new ClientError('a source edit must change something');
  return {
    url: `/control/compiled/source-edits/${encodeURIComponent(required(groupId, 'groupId'))}`,
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  };
}

/** Every change in one request lands in one publication. */
export function editCompiledAddressesRequest(changes: ReadonlyArray<CompiledAddressChange>): RequestSpec {
  return { url: '/control/compiled/addresses', method: 'PATCH', headers: JSON_HEADERS, body: addressChangesBody(changes) };
}

/** The same edit, derived by the gateway but never saved: what its review shows. */
export function previewCompiledAddressesRequest(changes: ReadonlyArray<CompiledAddressChange>): RequestSpec {
  return { url: '/control/compiled/addresses/preview', method: 'POST', headers: JSON_HEADERS, body: addressChangesBody(changes) };
}

function addressChangesBody(changes: ReadonlyArray<CompiledAddressChange>): string {
  if (changes.length === 0) throw new ClientError('an address edit must change something');
  return JSON.stringify({
    changes: changes.map((change) => ({
      clientDialectId: change.clientDialectId,
      address: required(change.address, 'public model id'),
      entry: change.entry === null ? null : {
        target: change.entry.modelGroupId !== undefined ? { modelGroupId: change.entry.modelGroupId }
          : change.entry.target === null ? null : { sourceGroupId: change.entry.target },
        replaces: change.entry.replaces,
        ...(change.entry.listed === undefined ? {} : { listed: change.entry.listed }),
      },
    })),
  });
}

/**
 * How the gateway reaches each reviewed Group in one publication: the saved one
 * (the address view's `serving`) or an edit's dry run. The gateway decides
 * this; read it through `groupReach`, never from saved ModelGroups or inventory
 * flags.
 */
export interface CompiledGroupReach {
  /** Groups with no id of their own that still serve, and what reaches each. */
  readonly memberOnly: ReadonlyArray<{ readonly groupId: string; readonly clientDialectId: string; readonly usedBy: ReadonlyArray<string> }>;
  /** Groups nothing reaches. */
  readonly unaddressed: ReadonlyArray<string>;
}

/** What the dashboard shows for one reviewed Group: the only reading of `CompiledGroupReach`. */
export type GroupReachStatus =
  | { readonly kind: 'served' }
  | { readonly kind: 'member-only'; readonly usedBy: ReadonlyArray<string> }
  | { readonly kind: 'not-callable' };

export function groupReach(reach: CompiledGroupReach, groupId: string): GroupReachStatus {
  const memberOnly = reach.memberOnly.find((entry) => entry.groupId === groupId);
  if (memberOnly !== undefined) return { kind: 'member-only', usedBy: memberOnly.usedBy };
  return reach.unaddressed.includes(groupId) ? { kind: 'not-callable' } : { kind: 'served' };
}

export function parseCompiledGroupReach(json: unknown): CompiledGroupReach {
  const fail = (): never => { throw new ClientError('unexpected /control/compiled/addresses/preview response shape'); };
  if (!isObject(json) || !Array.isArray(json.memberOnly) || !Array.isArray(json.unaddressed)) return fail();
  return {
    memberOnly: json.memberOnly.map((entry: unknown) => {
      if (!isObject(entry) || typeof entry.groupId !== 'string' || typeof entry.clientDialectId !== 'string' ||
        !Array.isArray(entry.usedBy) || !entry.usedBy.every((name) => typeof name === 'string')) return fail();
      return { groupId: entry.groupId, clientDialectId: entry.clientDialectId, usedBy: entry.usedBy };
    }),
    unaddressed: json.unaddressed.map((groupId: unknown) => (typeof groupId === 'string' ? groupId : fail())),
  };
}

export function listKeysRequest(): RequestSpec {
  return get('/control/keys');
}

export function listVirtualKeysRequest(): RequestSpec {
  return get('/control/virtual-keys');
}

// One-click observability toggle: PUT /control/observability { enabled }. The
// dashboard's "Enable observability" button calls this; the server persists
// `server.observability.enabled` through the audited control seam and the
// embedded store activates on the next restart (no hot reload).
export function enableObservabilityRequest(enabled: boolean): RequestSpec {
  return {
    url: '/control/observability',
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ enabled }),
  };
}

export function setKeyRequest(name: string, value: string): RequestSpec {
  const key = required(name, 'name');
  const secret = required(value, 'value');
  return {
    url: `/control/keys/${encodeURIComponent(key)}`,
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ value: secret }),
  };
}

export function setProviderConfigurationRequest(method: ProviderConfigurationMethod, settings: Record<string, string>, credentials: Record<string, string>): RequestSpec {
  return {
    url: `/control/keys/${encodeURIComponent(method.binding)}`,
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ configuration: { method: method.id, settings, credentials } }),
  };
}

export function removeKeyRequest(name: string): RequestSpec {
  return del(`/control/keys/${encodeURIComponent(required(name, 'name'))}`);
}

/**
 * Ask the server to MINT a virtual key. The body carries policy and nothing
 * else.
 *
 * DO NOT ADD A `key` FIELD BACK. The server rejects a body containing `key` or
 * `verifier` outright rather than ignoring it, and that refusal is the point of
 * the route: there is no caller-supplied value left for any response to echo.
 * The 201 body is the only time the token exists outside the caller's hands —
 * parse it with `parseMintedVirtualKey` and show it once.
 */
export function addVirtualKeyRequest(form: VirtualKeyForm): RequestSpec {
  const allowedModels = form.allowedModels?.map((m) => m.trim()).filter((m) => m !== '');
  const vk = allowedModels !== undefined && allowedModels.length > 0 ? { allowedModels } : {};
  return { url: '/control/virtual-keys', method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(vk) };
}

/**
 * Revoke by PUBLIC id. `keyId`, never the bearer: the raw key in a URL path
 * lands in access logs, proxy logs and browser history, which is why the server
 * moved this route to the public identifier.
 */
export function removeVirtualKeyRequest(keyId: string): RequestSpec {
  return del(`/control/virtual-keys/${encodeURIComponent(required(keyId, 'keyId'))}`);
}

// --- data-plane (the "fire a test call" panel) ------------------------------

// A single OpenAI-shaped tool call as returned by a tool-calling assistant turn
// (`content: null` + `tool_calls`). Stored VERBATIM on the assistant `ChatMessage`
// so the follow-up request round-trips a valid `tool_calls` array (the model then
// answers each call's `id` with a matching `role:'tool'` result).
export interface ToolCall {
  readonly id: string;
  readonly type: 'function';
  readonly function: { readonly name: string; readonly arguments: string };
  // Opaque provider extension echoed VERBATIM (Gemini carries its thought
  // signature at `extra_content.google.thought_signature`). The thread must
  // round-trip this untouched or Gemini 400s the tool-loop follow-up; the
  // dashboard never interprets it.
  readonly extra_content?: unknown;
}

// One turn in a chat thread. A plain text turn is `{ role, content }`; the thread
// also carries two STRUCTURED variants so the tool-call round-trip round-trips as
// a valid chat body (see `conversationRequest` serialization):
//   - an assistant turn that requested tools holds `tool_calls` verbatim (its
//     `content` is '' — the calls are the payload; the thread renders them from
//     `tool_calls` via `formatToolCalls`);
//   - a tool-result turn is `{ role:'tool', tool_call_id, content }`, answering
//     one assistant tool_call by id.
// Text-only threads never set the optional fields, so they serialize byte-for-byte
// as the old `{ role, content }` messages (backward compatible).
export interface ChatMessage {
  readonly role: 'user' | 'assistant' | 'system' | 'tool';
  readonly content: string;
  // Present on an assistant turn that requested tool calls (verbatim OpenAI shape).
  readonly tool_calls?: ReadonlyArray<ToolCall>;
  // Present on a tool-result turn: the assistant tool_call `id` this result answers.
  readonly tool_call_id?: string;
}

// Serializes one thread turn to its chat-completions wire shape. Text turns emit
// `{ role, content }` verbatim (backward compat); a tool-calling assistant turn
// with an empty content emits `content: null` (the canonical OpenAI shape the
// gateway ingress maps back to '') plus `tool_calls`; a tool-result turn carries
// its `tool_call_id`. Optional fields are omitted when absent so nothing new
// leaks onto a plain conversation.
function toWireMessage(m: ChatMessage): Record<string, unknown> {
  const hasToolCalls = m.tool_calls !== undefined && m.tool_calls.length > 0;
  const wire: Record<string, unknown> = {
    role: m.role,
    content: hasToolCalls && m.content === '' ? null : m.content,
  };
  if (hasToolCalls) wire['tool_calls'] = m.tool_calls;
  if (m.tool_call_id !== undefined) wire['tool_call_id'] = m.tool_call_id;
  return wire;
}

// The multi-turn conversation builder: takes the FULL accumulated `messages`
// thread (not a single prompt) and emits `{ model, messages: [...all turns] }`,
// so every Send carries the whole back-and-forth. `extra` merges example-driven
// params the same way as `testCallRequest`; the base slots (model/messages)
// always win. This is the generalization `testCallRequest` delegates to.
export function conversationRequest(
  model: string,
  messages: ReadonlyArray<ChatMessage>,
  extra?: Record<string, unknown>,
  tracing?: PlaygroundTracing,
  system?: string
): RequestSpec {
  const m = required(model, 'model');
  if (messages.length === 0) throw new ClientError('messages is required');
  // A non-blank System prompt is applied ONCE at the thread start as a leading
  // `system` message (chat dialect). It is skipped when the thread already opens
  // with a system turn, so a multi-turn conversation carries it exactly once.
  const sys = typeof system === 'string' ? system.trim() : '';
  const withSystem: ReadonlyArray<ChatMessage> =
    sys !== '' && messages[0]?.role !== 'system'
      ? [{ role: 'system', content: sys }, ...messages]
      : messages;
  // `extra` is spread FIRST so the base slots (model/messages) always win — an
  // example can layer on any capability but never clobber the call's identity.
  // Each turn is serialized to its wire shape so structured turns (assistant
  // tool_calls, tool results) round-trip verbatim; text turns are unchanged.
  const body = { ...(extra ?? {}), model: m, messages: withSystem.map(toWireMessage) };
  return {
    url: '/v1/chat/completions',
    method: 'POST',
    // `tracing` (Playground panel) adds x-tokedex-* observability headers; with no
    // tracing the header set is byte-identical to the bare Content-Type call.
    headers: { ...JSON_HEADERS, ...playgroundTraceHeaders(tracing) },
    body: JSON.stringify(body),
  };
}

// `extra` carries the example-driven body params (response_format, tools,
// reasoning_effort, stream, …) merged into the request body. The base shape
// (`model` + `messages`) always wins its slots; everything else is layered on
// so an example can opt into any capability without a new builder. With no
// `extra` the body is byte-identical to the original minimal call. This is the
// single-prompt special case of `conversationRequest` (a one-message thread).
export function testCallRequest(
  model: string,
  prompt: string,
  extra?: Record<string, unknown>,
  tracing?: PlaygroundTracing,
  system?: string
): RequestSpec {
  const p = required(prompt, 'prompt');
  return conversationRequest(model, [{ role: 'user', content: p }], extra, tracing, system);
}

// Builds a Responses-API test call. The Responses ingress treats a plain
// string `input` as a single user message, so the base test body is just
// `{ model, input }`. `extra` merges in example-driven params.
//
// The dashboard's capability examples are authored in CHAT-Completions shape
// (`response_format`, nested `tools:[{type:'function',function:{…}}]`,
// `reasoning_effort`). The Responses endpoint expects the SAME capabilities in
// a DIFFERENT wire shape (`text.format`, FLAT `tools:[{type:'function',name,…}]`,
// `reasoning.effort`). So before merging, we translate the chat-shaped params
// into the Responses dialect — otherwise flipping the API selector on a
// chat example would silently drop structured output (ignored param) or get
// the tool request rejected (`function tool requires a string "name"`).
export function testCallResponsesRequest(
  model: string,
  prompt: string,
  extra?: Record<string, unknown>,
  tracing?: PlaygroundTracing,
  system?: string,
  input?: string | readonly unknown[],
): RequestSpec {
  const m = required(model, 'model');
  const p = input ?? required(prompt, 'prompt');
  const sys = system?.trim() ?? '';
  // extra spread first so the base model/input slots always win (see chat builder).
  const body = { ...chatParamsToResponses(extra ?? {}), model: m, input: p, ...(sys ? { instructions: sys } : {}) };
  return {
    url: '/v1/responses',
    method: 'POST',
    headers: { ...JSON_HEADERS, ...playgroundTraceHeaders(tracing) },
    body: JSON.stringify(body),
  };
}

// Translates chat-shaped capability params into their Responses-dialect
// equivalents. Keys with no chat/responses divergence (e.g. `stream`) pass
// through unchanged; the known capability keys are rewritten per the ingress
// contracts (ingress/responses.ts parseTextFormat / parseTools / parseToolChoice
// / parseReasoningEffort). Malformed values are forwarded as-is so the gateway
// returns its own validation error rather than this layer silently swallowing.
function chatParamsToResponses(extra: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key in extra) {
    if (!Object.prototype.hasOwnProperty.call(extra, key)) continue;
    const value = extra[key];
    switch (key) {
      case 'response_format':
        out['text'] = { format: responseFormatToTextFormat(value) };
        break;
      case 'tools':
        out['tools'] = toolsToResponses(value);
        break;
      case 'tool_choice':
        out['tool_choice'] = toolChoiceToResponses(value);
        break;
      case 'reasoning_effort':
        out['reasoning'] = { effort: value };
        break;
      case 'max_completion_tokens':
        // Chat caps output with max_completion_tokens; the Responses ingress
        // names the same knob max_output_tokens.
        out['max_output_tokens'] = value;
        break;
      case 'logprobs':
        // Responses requests log probabilities through include, not a boolean.
        break;
      default:
        out[key] = value;
    }
  }
  if (extra['logprobs'] === true) {
    const include = Array.isArray(out['include']) ? out['include'] : [];
    out['include'] = [...new Set([...include, 'message.output_text.logprobs'])];
  }
  return out;
}

// chat `response_format` → Responses `text.format`. The chat json_schema wraps
// name/strict/schema under a `json_schema` object; the Responses form is FLAT
// (those fields are siblings of `type`). `json_object`/`text` already share
// their shape, so they pass through.
function responseFormatToTextFormat(rf: unknown): unknown {
  if (isObject(rf) && rf['type'] === 'json_schema' && isObject(rf['json_schema'])) {
    const js = rf['json_schema'];
    return {
      type: 'json_schema',
      ...(typeof js['name'] === 'string' ? { name: js['name'] } : {}),
      ...(typeof js['strict'] === 'boolean' ? { strict: js['strict'] } : {}),
      schema: js['schema'],
    };
  }
  return rf;
}

// chat nested tools `[{type:'function',function:{name,description,parameters}}]`
// → Responses FLAT tools `[{type:'function',name,description,parameters}]`.
function toolsToResponses(tools: unknown): unknown {
  if (!Array.isArray(tools)) return tools;
  return tools.map((t) => {
    if (isObject(t) && t['type'] === 'function' && isObject(t['function'])) {
      const fn = t['function'];
      return {
        type: 'function',
        ...(typeof fn['name'] === 'string' ? { name: fn['name'] } : {}),
        ...(typeof fn['description'] === 'string' ? { description: fn['description'] } : {}),
        ...(fn['parameters'] !== undefined ? { parameters: fn['parameters'] } : {}),
      };
    }
    return t;
  });
}

// chat forced-function `tool_choice:{type:'function',function:{name}}` →
// Responses FLAT `{type:'function',name}`. Plain 'auto'|'none'|'required' (and
// anything else) pass through unchanged.
function toolChoiceToResponses(tc: unknown): unknown {
  if (isObject(tc) && tc['type'] === 'function' && isObject(tc['function']) && typeof tc['function']['name'] === 'string') {
    return { type: 'function', name: tc['function']['name'] };
  }
  return tc;
}

// Builds an Anthropic Messages test call (`POST /v1/messages`). The Messages
// wire shape differs from chat: the prompt is a `messages:[{role:'user',…}]`
// array, and the System prompt is a TOP-LEVEL `system` string (not a message).
// The chat-dialect `extra` bag is translated into native tools, output format,
// effort and token limits. The effective Playground controls omit unavailable
// API knobs first.
export function testCallMessagesRequest(
  model: string,
  prompt: string,
  extra?: Record<string, unknown>,
  tracing?: PlaygroundTracing,
  system?: string,
  messages?: readonly MessagesMessage[],
): RequestSpec {
  const m = required(model, 'model');
  const p = messages ? prompt : required(prompt, 'prompt');
  const translated = chatParamsToMessages(extra ?? {});
  // The gateway's Messages API does not need max_tokens: left out, the model's
  // own output ceiling applies, as on the chat and Responses calls. Send it only
  // when the caller sets Max output tokens. A small fixed default ends a
  // reasoning model's reply while it is still thinking.
  const maxTokens = translated['max_tokens'];
  delete translated['max_tokens'];
  const sys = typeof system === 'string' ? system.trim() : '';
  // extra spread first so the base slots (model/max_tokens/messages) always win.
  const body = {
    ...translated,
    model: m,
    ...(typeof maxTokens === 'number' ? { max_tokens: maxTokens } : {}),
    messages: messages ?? [{ role: 'user', content: p }],
    ...(sys !== '' ? { system: sys } : {}),
  };
  return {
    url: '/v1/messages',
    method: 'POST',
    headers: { ...JSON_HEADERS, ...playgroundTraceHeaders(tracing) },
    body: JSON.stringify(body),
  };
}

// Translate capabilities, not model facts: the gateway's compiled authority
// decides whether a particular model supports the requested native options.
function chatParamsToMessages(extra: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = { effort: extra['reasoning_effort'] };
  const format = extra['response_format'];
  if (isObject(format) && format.type === 'json_schema' && isObject(format.json_schema)) {
    output['format'] = { type: 'json_schema', schema: format.json_schema.schema };
  }
  return {
    stream: extra['stream'], temperature: extra['temperature'], top_p: extra['top_p'],
    max_tokens: extra['max_completion_tokens'],
    tools: toolsToMessages(extra['tools']),
    tool_choice: toolChoiceToMessages(extra['tool_choice'], extra['parallel_tool_calls']),
    // Effort alone is an ingress contract: do not invent a model-specific
    // adaptive mode or manual budget. Undefined slots disappear on serialization.
    output_config: output['format'] !== undefined || output['effort'] !== undefined ? output : undefined,
  };
}

function toolsToMessages(tools: unknown): unknown {
  if (!Array.isArray(tools)) return tools;
  return tools.map((tool: unknown) => {
    if (!isObject(tool) || !isObject(tool.function)) return tool;
    const fn = tool.function;
    return { name: fn.name, description: fn.description, input_schema: fn.parameters };
  });
}

function toolChoiceToMessages(choice: unknown, parallel: unknown): unknown {
  let nativeChoice: Record<string, unknown> | undefined;
  if (choice === 'auto' || choice === 'none') nativeChoice = { type: choice };
  else if (choice === 'required') nativeChoice = { type: 'any' };
  else if (isObject(choice) && choice.type === 'function' && isObject(choice.function)) {
    nativeChoice = { type: 'tool', name: choice.function.name };
  }
  if (nativeChoice && nativeChoice.type !== 'none' && typeof parallel === 'boolean') {
    nativeChoice['disable_parallel_tool_use'] = !parallel;
  }
  return nativeChoice ?? choice;
}

// --- playground options bag (advanced params + tracing) ---------------------
//
// The Playground panels compose two independent things: a chat-dialect body-
// param bag (fed to the builders as `extra`) and a set of x-tokedex-* tracing
// headers. Both apply OMIT-WHEN-DEFAULT semantics, so a bare call with an empty
// bag stays byte-identical to the minimal `{ model, messages }` body carrying
// only Content-Type — every knob is opt-in. The body bag is authored in the
// chat dialect; on the Responses endpoint the builder's `chatParamsToResponses`
// translator rewrites the shared capability keys (see above).

/**
 * The Playground's max output until the person sets one. A cancelled stream
 * reports no usage, so the gateway charges it as if it had used its whole
 * output allowance: an unset maximum would charge the model's full ceiling.
 */
export const PLAYGROUND_DEFAULT_MAX_OUTPUT_TOKENS = 16_384;
/** Below this, the page says the budget left today limits replies. */
export const PLAYGROUND_MIN_AFFORDABLE_OUTPUT_TOKENS = 256;

/** What bounds the Playground's default max output for the chosen model. */
export interface PlaygroundOutputLimits {
  /** The model's own maximum on this API, from the catalogue. */
  readonly modelMaxOutputTokens?: number | undefined;
  /** The cheapest output price, USD per million tokens, of the deployments the request may reach; 0 when one is free. */
  readonly outputUsdPerMillion?: number | undefined;
  /** What the key's tightest budget has left, in USD, as `GET /v1/limits` reports it. */
  readonly remainingUsd?: number | undefined;
}

/**
 * The max output the Playground sends, and whether today's budget is nearly
 * spent. Once the person has set a value, it is theirs (nothing, when they
 * cleared it). Otherwise it is the smallest of 16,384, the model's maximum and
 * the output the key's remaining budget buys at the model's output price
 * (input ignored), rounded down. It is never unset for want of budget: when
 * that buys fewer than 256 tokens `nearlySpent` says so, and when it buys none
 * `spent` says so and nothing may be sent.
 */
export function playgroundMaxOutputTokens(
  field: { readonly value: string; readonly chosen: boolean },
  limits: PlaygroundOutputLimits = {},
): { readonly maxOutputTokens: number | undefined; readonly nearlySpent: boolean; readonly spent: boolean } {
  if (field.chosen) return { maxOutputTokens: field.value.trim() === '' ? undefined : Number(field.value), nearlySpent: false, spent: false };
  const model = limits.modelMaxOutputTokens !== undefined && limits.modelMaxOutputTokens > 0 ? limits.modelMaxOutputTokens : Infinity;
  const { outputUsdPerMillion: price, remainingUsd } = limits;
  const affordable = price !== undefined && price > 0 && remainingUsd !== undefined
    ? Math.floor((Math.max(0, remainingUsd) * 1_000_000) / price)
    : Infinity;
  if (affordable < 1) return { maxOutputTokens: undefined, nearlySpent: true, spent: true };
  const maxOutputTokens = Math.floor(Math.min(PLAYGROUND_DEFAULT_MAX_OUTPUT_TOKENS, model, affordable));
  // Said only when the budget, not the model, is what holds replies under the floor.
  const nearlySpent = affordable < PLAYGROUND_MIN_AFFORDABLE_OUTPUT_TOKENS && maxOutputTokens === affordable;
  return { maxOutputTokens, nearlySpent, spent: false };
}

/** The calling key's budgets and rate limits. */
export function keyLimitsRequest(): RequestSpec {
  return get('/v1/limits');
}

/**
 * What the tightest budget `GET /v1/limits` discloses has left, in USD, for a
 * request naming `model`: the key's own budgets and any set on that model.
 * 0 when one of them is exhausted, even one that discloses no amount;
 * undefined when none discloses an amount.
 */
export function remainingBudgetUsd(json: unknown, model: string): number | undefined {
  if (!isObject(json) || !Array.isArray(json['budgets'])) return undefined;
  let least: number | undefined;
  for (const budget of json['budgets']) {
    if (!isObject(budget) || (budget['model'] !== undefined && budget['model'] !== model)) continue;
    if (budget['exhausted'] === true) return 0;
    const remaining = typeof budget['remaining_usd'] === 'string' ? Number(budget['remaining_usd']) : NaN;
    if (Number.isFinite(remaining) && (least === undefined || remaining < least)) least = remaining;
  }
  return least;
}

// The Parameters-panel knobs. All optional; each maps to at most one body field.
export interface PlaygroundParams {
  readonly temperature?: number | undefined;
  readonly topP?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly seed?: number | undefined;
  // '' (Default) omits the field; otherwise 'low' | 'medium' | 'high'.
  readonly reasoningEffort?: string | undefined;
  // Reserved gateway routing hint (`task_type`, consumed + stripped by the
  // gateway). Any string; blank omits.
  readonly taskType?: string | undefined;
  readonly stream?: boolean | undefined;
  readonly jsonMode?: boolean | undefined;
  readonly structuredOutput?: { readonly name: string; readonly strict?: boolean; readonly schema: unknown } | undefined;
  readonly toolMode?: boolean | undefined;
  readonly parallelTools?: boolean | undefined;
  readonly logprobs?: boolean | undefined;
  readonly topLogprobs?: number | undefined;
}

// The Tracing-panel knobs → x-tokedex-* headers.
export interface PlaygroundTracing {
  readonly trace?: boolean | undefined;
  readonly captureText?: boolean | undefined;
  // Comma-separated; forwarded verbatim (the gateway splits on comma).
  readonly tags?: string | undefined;
  readonly trajectoryId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly projectName?: string | undefined;
  /** The providers allowed to serve the call, comma-separated (`x-tokedex-provider`); blank for any. */
  readonly provider?: string | undefined;
}

// The demo function tool attached when `toolMode` is on — the canonical
// `get_weather` tool, matching the playground's tool-call example prompt ("What's
// the weather in …?") so a weather-ish turn yields a genuine tool_calls reply
// instead of the model refusing for lack of live data.
const PLAYGROUND_DEMO_TOOL = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Get the current weather for a location',
    parameters: {
      type: 'object',
      properties: {
        location: { type: 'string' },
        unit: { type: 'string', enum: ['celsius', 'fahrenheit'] },
      },
      required: ['location'],
      additionalProperties: false,
    },
  },
};

const REASONING_EFFORTS: ReadonlyArray<string> = ['low', 'medium', 'high'];

// Chat-dialect body params from the Parameters panel. OMIT-WHEN-DEFAULT: numbers
// ride only when finite; boolean toggles only when true; reasoning_effort only
// for a known level; task_type only when non-blank. top_logprobs rides logprobs
// (OpenAI requires `logprobs:true` for it to take effect), so it is dropped when
// logprobs is off.
export function playgroundChatBody(params?: PlaygroundParams): Record<string, unknown> {
  const p = params ?? {};
  const body: Record<string, unknown> = {};
  if (p.stream === true) body['stream'] = true;
  if (isFiniteNumber(p.temperature)) body['temperature'] = p.temperature;
  if (isFiniteNumber(p.topP)) body['top_p'] = p.topP;
  if (isFiniteNumber(p.maxOutputTokens)) body['max_completion_tokens'] = p.maxOutputTokens;
  if (isFiniteNumber(p.seed)) body['seed'] = p.seed;
  if (typeof p.reasoningEffort === 'string' && REASONING_EFFORTS.indexOf(p.reasoningEffort) >= 0) {
    body['reasoning_effort'] = p.reasoningEffort;
  }
  if (p.jsonMode === true) body['response_format'] = p.structuredOutput
    ? { type: 'json_schema', json_schema: p.structuredOutput }
    : { type: 'json_object' };
  if (p.toolMode === true) {
    body['tools'] = [PLAYGROUND_DEMO_TOOL];
    body['tool_choice'] = 'auto';
  }
  if (p.parallelTools === true) body['parallel_tool_calls'] = true;
  if (p.logprobs === true) {
    body['logprobs'] = true;
    if (isFiniteNumber(p.topLogprobs)) body['top_logprobs'] = p.topLogprobs;
  }
  if (typeof p.taskType === 'string' && p.taskType.trim() !== '') body['task_type'] = p.taskType.trim();
  return body;
}

export type PlaygroundEndpoint = 'chat' | 'responses' | 'messages';

/** Native Messages content stays opaque, including signed thinking blocks. */
export interface MessagesMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string | readonly unknown[];
}

/** API availability, shared by the visible controls and the request boundary. */
export function effectivePlaygroundParams(endpoint: PlaygroundEndpoint, params: PlaygroundParams = {}, hasToolTurn = false): {
  readonly params: PlaygroundParams;
  readonly disabled: Readonly<Partial<Record<keyof PlaygroundParams, string>>>;
} {
  const disabled: Partial<Record<keyof PlaygroundParams, string>> = {};
  disabled.taskType = 'The gateway supports only general task routing on every API.';
  if (!params.toolMode) disabled.parallelTools = 'Enable Tool call to configure parallel tools.';
  if (endpoint === 'messages') {
    disabled.seed = 'Messages does not support Seed.';
    disabled.logprobs = disabled.topLogprobs = 'Messages does not support Logprobs.';
  }
  if (endpoint === 'messages') {
    if (!params.structuredOutput) disabled.jsonMode = 'Messages supports a structured-output schema, not generic JSON-object mode.';
  }
  if (endpoint === 'chat' && (params.toolMode || hasToolTurn)) {
    disabled.stream = 'Chat tool calls are buffered so complete tool turns can be continued.';
  }
  const effective = { ...params };
  for (const key of Object.keys(disabled) as (keyof PlaygroundParams)[]) delete effective[key];
  return { params: effective, disabled };
}

export interface PlaygroundRequestInput {
  readonly endpoint: PlaygroundEndpoint;
  readonly model: string;
  readonly prompt: string;
  readonly system?: string | undefined;
  readonly params?: PlaygroundParams | undefined;
  readonly tracing?: PlaygroundTracing | undefined;
  /** Accumulated Chat turns, before the next prompt or pending tool results. */
  readonly thread?: readonly ChatMessage[] | undefined;
  readonly pendingResults?: Readonly<Record<string, string>> | undefined;
  /** Native Responses history, kept separately from the Chat thread. */
  readonly responsesInput?: string | readonly unknown[] | undefined;
  /** Full native Messages replay, never converted through Chat storage. */
  readonly messagesInput?: readonly MessagesMessage[] | undefined;
}

/** Serialize once; spec is the wire request, messages are system-free Chat storage turns. */
export function buildPlaygroundRequest(input: PlaygroundRequestInput): { readonly spec: RequestSpec; readonly messages: ChatMessage[] } {
  const thread = input.endpoint === 'chat' ? input.thread ?? [] : [];
  const pending = thread.at(-1)?.role === 'assistant' ? thread.at(-1)?.tool_calls ?? [] : [];
  const effective = effectivePlaygroundParams(input.endpoint, input.params, pending.length > 0);
  const extra = playgroundChatBody(effective.params);
  if (input.endpoint === 'responses') return {
    // Stateless native replay requires disclosure of the opaque reasoning item.
    // The Responses translator merges this include with optional logprobs.
    spec: testCallResponsesRequest(input.model, input.prompt, { ...extra, include: ['reasoning.encrypted_content'] }, input.tracing, input.system, input.responsesInput), messages: [],
  };
  if (input.endpoint === 'messages') return {
    spec: testCallMessagesRequest(input.model, input.prompt, extra, input.tracing, input.system, input.messagesInput), messages: [],
  };
  const messages: ChatMessage[] = [
    ...thread,
    ...(pending.length ? pending.map((call) => toolResultTurn(call.id, input.pendingResults?.[call.id] ?? autoToolResultContent(call)))
      : [{ role: 'user' as const, content: required(input.prompt, 'prompt') }]),
  ];
  return { spec: conversationRequest(input.model, messages, extra, input.tracing, input.system), messages };
}

// The x-tokedex-* tracing headers from the Tracing panel. `trace` is sent explicitly
// ('1' on / '0' off) so the toggle is authoritative even when the gateway traces
// by default; every other header is OMITTED when blank. `projectName` sets both
// x-tokedex-project-name and the x-tokedex-project alias the gateway also accepts.
export function playgroundTraceHeaders(tracing?: PlaygroundTracing): Record<string, string> {
  const t = tracing ?? {};
  const headers: Record<string, string> = {};
  if (t.trace === true) headers['x-tokedex-trace'] = '1';
  else if (t.trace === false) headers['x-tokedex-trace'] = '0';
  if (t.captureText === true) headers['x-tokedex-trace-text'] = '1';
  const tags = trimmedOrUndefined(t.tags);
  if (tags !== undefined) headers['x-tokedex-tags'] = tags;
  const trajectoryId = trimmedOrUndefined(t.trajectoryId);
  if (trajectoryId !== undefined) headers['x-tokedex-trajectory-id'] = trajectoryId;
  const projectId = trimmedOrUndefined(t.projectId);
  if (projectId !== undefined) headers['x-tokedex-project-id'] = projectId;
  const projectName = trimmedOrUndefined(t.projectName);
  if (projectName !== undefined) {
    headers['x-tokedex-project-name'] = projectName;
    headers['x-tokedex-project'] = projectName;
  }
  const provider = trimmedOrUndefined(t.provider);
  if (provider !== undefined) headers['x-tokedex-provider'] = provider;
  return headers;
}

// --- conversation trajectory pinning ---------------------------------------

// The decision output for one conversation send: the concrete trajectory id to
// ride this turn, plus the pin state to carry to the next turn.
export interface PinnedTrajectory {
  // The trajectory id to send on this turn (mirror of `pinned`; '' = none).
  readonly trajectoryId: string;
  // The pin to remember for the thread's lifetime ('' before anything is pinned).
  readonly pinned: string;
  // The trajectory-field value `pinned` was derived from — a later turn whose
  // field differs is treated as a manual override and re-pins verbatim.
  readonly base: string;
}

// Conversation mode shares ONE trajectory across every turn of a thread, so the
// turns land as spans of a single trace instead of scattering across per-run
// traces. Pinning rules:
//   - First send of the thread (no pin yet) → mint a fresh, unique id from the
//     field value plus `suffix` (blank field → no trajectory).
//   - Later sends with an unchanged field → reuse the pin verbatim, regardless
//     of the "New trajectory each run" toggle.
//   - Later sends whose field differs from what the pin was derived from → treat
//     as a manual override and re-pin to the field value verbatim (no suffix).
// Clearing/resetting the thread resets the pin to '' upstream, so the next send
// mints a new one.
export function pinnedTrajectory(
  field: string,
  prevPinned: string,
  prevBase: string,
  suffix: string,
): PinnedTrajectory {
  const f = field.trim();
  // First send of the thread → mint a fresh, unique trajectory from the field.
  if (prevPinned === '') {
    const id = f === '' ? '' : `${f}-${suffix}`;
    return { trajectoryId: id, pinned: id, base: f };
  }
  // Field changed since the pin was minted → manual override, respected verbatim.
  if (f !== prevBase) {
    return { trajectoryId: f, pinned: f, base: f };
  }
  // Unchanged field → reuse the pinned trajectory across the whole thread.
  return { trajectoryId: prevPinned, pinned: prevPinned, base: prevBase };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && isFinite(value);
}

// --- auth -------------------------------------------------------------------

// Returns a NEW spec with the master key attached as a bearer token. The key
// lives in the browser's sessionStorage (never in the served assets); the glue
// calls this just before fetch.
export function withBearer(spec: RequestSpec, masterKey: string): RequestSpec {
  return { ...spec, headers: { ...spec.headers, Authorization: `Bearer ${masterKey}` } };
}

/** The header a signed-in page proves itself with on every unsafe request (user management on). */
export const CSRF_HEADER = 'X-TOKEDEX-CSRF';

// A session cookie rides along with every request the browser makes, so the
// gateway takes an unsafe request on a cookie only with the session's CSRF
// token, which no other page can read. A GET changes nothing and never needs
// it, so its spec is returned unchanged and the token is not sent where it is
// not asked for.
export function withCsrf(spec: RequestSpec, csrfToken: string): RequestSpec {
  if (spec.method === 'GET') return spec;
  return { ...spec, headers: { ...spec.headers, [CSRF_HEADER]: required(csrfToken, 'csrfToken') } };
}

export type KeySource = 'store' | 'environment' | 'unset';

export interface KeyView {
  readonly name: string;
  readonly source: KeySource;
  /**
   * Provider kinds this binding feeds, as the SERVING authority reports them.
   * Use this admitted answer rather than inferring a provider from a binding
   * name; operator-selected compiled references can use a different binding.
   */
  readonly providers: ReadonlyArray<string>;
  /**
   * What to call each of `providers`, and where to get a key for it, in the
   * same order. A gateway that does not say gets the provider id and no link.
   */
  readonly providerInfo: ReadonlyArray<KeyProviderView>;
  readonly configuration?: readonly ProviderConfigurationMethod[];
  readonly fieldOnly?: true;
  readonly setting?: { readonly label: string; readonly value: string | null };
  /** What is wrong with how this Provider's credentials are set, and what to do: the gateway's words, as it logs them. */
  readonly warning?: string;
  /** This key, or its key pool, is set but not used, because the principal `by` takes precedence. */
  readonly ignored?: { readonly by: string; readonly what: 'key' | 'key pool' | 'key and key pool' };
}

export interface ProviderConfigurationMethod {
  readonly id: string;
  readonly label: string;
  readonly binding: string;
  readonly fields: readonly ProviderConfigurationField[];
}

export interface ProviderConfigurationField {
  readonly name: string;
  readonly label: string;
  readonly kind: 'secret' | 'secret-json' | 'setting';
  readonly required: boolean;
  readonly configured: boolean;
}

export interface KeyProviderView {
  readonly id: string;
  readonly displayName: string;
  readonly apiKeyUrl: string | null;
}

const KEY_SOURCES: ReadonlyArray<KeySource> = ['store', 'environment', 'unset'];

/**
 * Whether a credential is configured, as the Providers page and the quick
 * start show it: green wherever the gateway finds a value, stored or from the
 * environment, and red where nothing satisfies the binding.
 */
export function credentialStatus(key: Pick<KeyView, 'source'>): { readonly configured: boolean; readonly label: string; readonly tone: 'ok' | 'err' } {
  if (key.source === 'store') return { configured: true, label: 'Stored in the gateway', tone: 'ok' };
  if (key.source === 'environment') return { configured: true, label: 'From the environment', tone: 'ok' };
  return { configured: false, label: 'Not configured', tone: 'err' };
}

/**
 * What a credential's row warns about, in the gateway's words, or null: a key
 * ignored beside a workload identity principal (`tone: 'warn'`), or a
 * credential the gateway cannot use (`tone: 'err'`).
 */
export function credentialNotice(key: Pick<KeyView, 'warning' | 'ignored'>): { readonly tone: 'warn' | 'err'; readonly text: string } | null {
  if (key.warning === undefined) return null;
  return { tone: key.ignored === undefined ? 'err' : 'warn', text: key.warning };
}

/** The providers a credential feeds, by their display names, or null for a key no binding claims. */
export function credentialProviderNames(key: Pick<KeyView, 'providerInfo'>): string | null {
  return key.providerInfo.map((provider) => provider.displayName).join(', ') || null;
}

// Narrows GET /control/keys. An unknown `source` is a typed error rather than a
// silent default: guessing "store" for a value this build does not understand
// would put a Remove button on a credential the gateway cannot delete.
export function parseKeys(json: unknown): ReadonlyArray<KeyView> {
  if (!Array.isArray(json)) throw new ClientError('unexpected /control/keys response shape');
  return json.map((value): KeyView => {
    if (!isObject(value) || typeof value.name !== 'string' || value.name === '') {
      throw new ClientError('unexpected /control/keys entry shape');
    }
    const source = value.source;
    if (typeof source !== 'string' || !KEY_SOURCES.includes(source as KeySource)) {
      throw new ClientError('unexpected /control/keys credential source');
    }
    // Absent or malformed reads as "no authority answer", which falls the row
    // back to the dashboard's own mapping rather than failing the whole page.
    const providers = Array.isArray(value.providers)
      ? value.providers.filter((provider): provider is string => typeof provider === 'string' && provider !== '')
      : [];
    const info = new Map<string, KeyProviderView>();
    if (Array.isArray(value.providerInfo)) {
      for (const entry of value.providerInfo) {
        if (!isObject(entry) || typeof entry.id !== 'string') continue;
        info.set(entry.id, {
          id: entry.id,
          displayName: typeof entry.displayName === 'string' && entry.displayName !== '' ? entry.displayName : entry.id,
          apiKeyUrl: typeof entry.apiKeyUrl === 'string' && /^https:\/\//.test(entry.apiKeyUrl) ? entry.apiKeyUrl : null,
        });
      }
    }
    const providerInfo = providers.map((id) => info.get(id) ?? { id, displayName: id, apiKeyUrl: null });
    const setting = value.setting;
    return { name: value.name, source: source as KeySource, providers, providerInfo,
      ...(value.configuration === undefined ? {} : { configuration: parseProviderConfiguration(value.configuration) }),
      ...(value.fieldOnly === true ? { fieldOnly: true } : {}),
      ...(isObject(setting) && typeof setting.label === 'string' && (setting.value === null || typeof setting.value === 'string')
        ? { setting: { label: setting.label, value: setting.value } } : {}),
      ...(typeof value.warning === 'string' && value.warning !== '' ? { warning: value.warning } : {}),
      ...(isObject(value.ignored) && typeof value.ignored.by === 'string' && value.ignored.by !== ''
        && (value.ignored.what === 'key' || value.ignored.what === 'key pool' || value.ignored.what === 'key and key pool')
        ? { ignored: { by: value.ignored.by, what: value.ignored.what } } : {}),
    };
  });
}

function parseProviderConfiguration(value: unknown): readonly ProviderConfigurationMethod[] {
  if (!Array.isArray(value) || value.length === 0) throw new ClientError('unexpected provider configuration methods');
  return value.map((method: unknown): ProviderConfigurationMethod => {
    if (!isObject(method) || typeof method.id !== 'string' || typeof method.label !== 'string' || typeof method.binding !== 'string'
      || !Array.isArray(method.fields) || method.fields.length === 0) throw new ClientError('unexpected provider configuration method');
    const fields = method.fields.map((field: unknown): ProviderConfigurationField => {
      if (!isObject(field) || typeof field.name !== 'string' || typeof field.label !== 'string' || typeof field.required !== 'boolean'
        || typeof field.configured !== 'boolean' || (field.kind !== 'secret' && field.kind !== 'secret-json' && field.kind !== 'setting')) {
        throw new ClientError('unexpected provider configuration field');
      }
      const { name, label, kind, required, configured } = field;
      return { name, label, kind, required, configured };
    });
    const { id, label, binding } = method;
    return { id, label, binding, fields };
  });
}

/** Protocol-qualified public discovery. Legacy discovery has no protocol fields. */
export interface PublicModelView {
  readonly id: string;
  readonly clientDialectId?: string;
  /** The providers a call with this key could be served by (`provider_ids`). */
  readonly providerIds?: readonly string[];
  /** An operator's custom model, which `/v1/models` lists after every reviewed one. */
  readonly unreviewed?: true;
}

export function parseModels(json: unknown): ReadonlyArray<PublicModelView> {
  if (!isObject(json) || !Array.isArray(json.data)) throw new ClientError('unexpected /v1/models response shape');
  return json.data.map((value): PublicModelView => {
    if (!isObject(value) || typeof value.id !== 'string' || !value.id) throw new ClientError('unexpected public model entry shape');
    const { client_dialect_id: clientDialectId } = value;
    const unreviewed = value.trust === 'unreviewed' ? { unreviewed: true as const } : {};
    const providers = Array.isArray(value.provider_ids) && value.provider_ids.every((id) => typeof id === 'string')
      ? { providerIds: value.provider_ids } : {};
    if (clientDialectId === undefined) return { id: value.id, ...unreviewed, ...providers };
    if (typeof clientDialectId !== 'string') throw new ClientError('unexpected public model protocol identity');
    return { id: value.id, clientDialectId, ...unreviewed, ...providers };
  });
}

/** The models callable on one Playground API, in the gateway's order, marked custom where `/v1/models` says so. */
export function playgroundModelCandidates(models: ReadonlyArray<PublicModelView>, endpoint: string): ModelCandidate[] {
  const dialect = (CLIENT_DIALECTS as Readonly<Record<string, string>>)[endpoint];
  if (dialect === undefined) return [];
  // Legacy routes share the same registry across dialects. Compiled routes must
  // match the full installed public identity, before aliases are deduplicated.
  const seen = new Set<string>();
  const candidates: ModelCandidate[] = [];
  for (const model of models) {
    if ((model.clientDialectId !== undefined && model.clientDialectId !== dialect) || seen.has(model.id)) continue;
    seen.add(model.id);
    candidates.push(model.unreviewed === true ? { id: model.id, kind: 'custom' } : { id: model.id });
  }
  return candidates;
}

export interface NativeBatchCapability {
  readonly operation: string;
  readonly status: 'supported' | 'unsupported' | 'unverified';
  readonly available: boolean;
  readonly unavailableReason?: string;
}

function parseNativeBatchCapabilities(value: unknown): readonly NativeBatchCapability[] {
  const fail = (): never => { throw new ClientError('unexpected Native Batch capability shape'); };
  if (!Array.isArray(value)) return fail();
  return value.map((entry: unknown) => {
    if (!isObject(entry) || typeof entry.operation !== 'string' || typeof entry.available !== 'boolean'
      || !['supported', 'unsupported', 'unverified'].includes(String(entry.status))
      || (entry.unavailableReason !== undefined && typeof entry.unavailableReason !== 'string')) return fail();
    return { operation: entry.operation, status: entry.status as NativeBatchCapability['status'], available: entry.available,
      ...(entry.unavailableReason === undefined ? {} : { unavailableReason: entry.unavailableReason }) };
  });
}

export type CompiledGatewayStatus = 'routeable' | 'unsupported_by_gateway' | 'disabled';

export interface CompiledGroupView {
  /** Every provider the Group's members are on. */
  readonly providerIds?: readonly string[];
  /** The providers a call could be sent to now, its fallbacks' included: their credentials and endpoint are ready. */
  readonly readyProviderIds?: readonly string[];
  /** How the Group picks among its members, such as `routing.ordered.v1`. */
  readonly routingStrategyId?: string;
  /** Present when an operator's provider order, not the catalogue, set the Group's routing. */
  readonly routingSetBy?: 'operator';
  /**
   * The catalogue's default order of the Group's providers (cheapest list
   * price, then first-party, then A–Z), present beside an operator's order;
   * without one the Group's own member order already is the default.
   */
  readonly defaultProviderOrder?: readonly string[];
  /** Its members, in the order the Group holds them: an In order Group tries them in this order. */
  readonly deploymentIds?: readonly string[];
  readonly nativeBatch?: readonly NativeBatchCapability[];
  readonly groupId: string;
  readonly publicModelId: string;
  readonly clientDialectId: string;
  readonly enabled: boolean;
  readonly listed: boolean;
  /** Endpoint configuration and local credentials, not provider health or entitlement. */
  readonly available?: boolean;
  readonly gatewayStatus?: CompiledGatewayStatus;
  /** False for a member-only instance: it answers no id, and serves only through a ModelGroup or fallback. */
  readonly addressable: boolean;
  /** The UTC day (`YYYY-MM-DD`) the catalogue added the Group's model; absent when the catalogue does not date it. */
  readonly addedAt?: string;
  /** Public Artificial Analysis release, when the catalogue has one. */
  readonly releaseSlug?: string;
}

/** Whether a value is a real UTC calendar day written `YYYY-MM-DD`. */
export function isCalendarDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

export function parseCompiledGroups(json: unknown): ReadonlyArray<CompiledGroupView> {
  if (!isObject(json) || !Array.isArray(json.data)) throw new ClientError('unexpected /v1/compiled/groups response shape');
  return json.data.map((value): CompiledGroupView => {
    if (!isObject(value) || typeof value.groupId !== 'string' || typeof value.publicModelId !== 'string' ||
      typeof value.clientDialectId !== 'string' || typeof value.enabled !== 'boolean' || typeof value.listed !== 'boolean'
      || (value.available !== undefined && typeof value.available !== 'boolean')
      || (value.gatewayStatus !== undefined && !isCompiledGatewayStatus(value.gatewayStatus))
      || (value.addedAt !== undefined && !isCalendarDay(value.addedAt))) {
      throw new ClientError('unexpected compiled Group entry shape');
    }
    return {
      groupId: value.groupId, publicModelId: value.publicModelId, clientDialectId: value.clientDialectId, enabled: value.enabled, listed: value.listed,
      ...(value.providerIds === undefined ? {} : { providerIds: strings(value.providerIds) }),
      ...(value.readyProviderIds === undefined ? {} : { readyProviderIds: strings(value.readyProviderIds) }),
      ...(typeof value.routingStrategyId === 'string' ? { routingStrategyId: value.routingStrategyId } : {}),
      ...(value.routingSetBy === 'operator' ? { routingSetBy: 'operator' as const } : {}),
      ...(value.routingSetBy === 'operator' && value.defaultProviderOrder !== undefined ? { defaultProviderOrder: strings(value.defaultProviderOrder) } : {}),
      ...(value.deploymentIds === undefined ? {} : { deploymentIds: strings(value.deploymentIds) }),
      addressable: value.addressable !== false,
      ...(value.addedAt === undefined ? {} : { addedAt: value.addedAt }),
      ...(typeof value.releaseSlug === 'string' ? { releaseSlug: value.releaseSlug } : {}),
      ...(value.available === undefined ? {} : { available: value.available }),
      ...(value.gatewayStatus === undefined ? {} : { gatewayStatus: value.gatewayStatus }),
      ...(value.nativeBatch === undefined ? {} : { nativeBatch: parseNativeBatchCapabilities(value.nativeBatch) }),
    };
  });
}

export interface CompiledCustomRouteView {
  readonly groupId: string;
  readonly publicModelId: string;
  readonly clientDialectId: string;
  readonly providerOrder: readonly string[];
  readonly defaultProviderOrder: readonly string[];
  readonly readyProviderIds?: readonly string[];
  readonly routingSetBy?: 'operator';
  readonly listed: boolean;
  readonly available: boolean;
}

export function parseCompiledCustomRoutes(json: unknown): readonly CompiledCustomRouteView[] {
  if (!isObject(json) || json.unreviewed_routes === undefined) return [];
  if (!Array.isArray(json.unreviewed_routes)) throw new ClientError('unexpected custom model route inventory');
  return json.unreviewed_routes.map((value: unknown): CompiledCustomRouteView => {
    if (!isObject(value) || typeof value.groupId !== 'string' || typeof value.publicModelId !== 'string' || typeof value.clientDialectId !== 'string'
      || typeof value.listed !== 'boolean' || typeof value.available !== 'boolean') throw new ClientError('unexpected custom model route');
    return { groupId: value.groupId, publicModelId: value.publicModelId, clientDialectId: value.clientDialectId,
      providerOrder: strings(value.providerOrder), defaultProviderOrder: strings(value.defaultProviderOrder), listed: value.listed, available: value.available,
      ...(value.routingSetBy === 'operator' ? { routingSetBy: 'operator' } : {}),
      ...(value.readyProviderIds === undefined ? {} : { readyProviderIds: strings(value.readyProviderIds) }) };
  });
}

/** A catalogue price per million tokens, in USD, as decimal strings. */
export interface CompiledDeploymentPrice {
  readonly input: string;
  readonly output: string;
  readonly cachedInput?: string;
}

/** One deployment a reviewed Group reaches: a provider serving a model, with the catalogue facts it is listed by. */
export interface CompiledDeploymentView {
  readonly deploymentId: string;
  readonly providerId: string;
  /** The provider's name in the catalogue; absent where the gateway does not know it. */
  readonly providerName?: string;
  readonly upstreamModelId: string;
  /** Whether a call could be sent to it now: its credentials and endpoint are ready. */
  readonly ready: boolean;
  readonly price?: CompiledDeploymentPrice;
  /** The Groups it serves through. */
  readonly groupIds: readonly string[];
}

/** The `deployments` of `/v1/compiled/groups`; none from a gateway that does not report them. */
export function parseCompiledDeployments(json: unknown): ReadonlyArray<CompiledDeploymentView> {
  const fail = (): never => { throw new ClientError('unexpected compiled deployment entry shape'); };
  if (!isObject(json) || json.deployments === undefined) return [];
  if (!Array.isArray(json.deployments)) return fail();
  const decimal = (value: unknown) => (typeof value === 'string' ? value : fail());
  return json.deployments.map((value: unknown): CompiledDeploymentView => {
    if (!isObject(value) || typeof value.deploymentId !== 'string' || typeof value.providerId !== 'string'
      || typeof value.upstreamModelId !== 'string' || typeof value.ready !== 'boolean' || !Array.isArray(value.groups)
      || (value.providerName !== undefined && typeof value.providerName !== 'string')) return fail();
    const price = value.price === undefined ? undefined : isObject(value.price) ? value.price : fail();
    return {
      deploymentId: value.deploymentId, providerId: value.providerId, upstreamModelId: value.upstreamModelId, ready: value.ready,
      ...(typeof value.providerName === 'string' ? { providerName: value.providerName } : {}),
      ...(price === undefined ? {} : { price: {
        input: decimal(price.input), output: decimal(price.output),
        ...(price.cached_input === undefined ? {} : { cachedInput: decimal(price.cached_input) }),
      } }),
      groupIds: value.groups.map((group: unknown) => (isObject(group) && typeof group.groupId === 'string' ? group.groupId : fail())),
    };
  });
}

function isCompiledGatewayStatus(value: unknown): value is CompiledGatewayStatus {
  return value === 'routeable' || value === 'unsupported_by_gateway' || value === 'disabled';
}

/** One served ModelGroup on the data plane: its compiled id answers one public model id. */
export interface CompiledModelGroupInventory {
  readonly modelGroupId: string;
  readonly publicModelId: string;
  readonly enabled: boolean;
  readonly listed: boolean;
  readonly strategy: { readonly id: string; readonly version: string };
  readonly maxRequestNativeAttempts: number;
  readonly fallbackEligibleFailureClasses: ReadonlyArray<string>;
  readonly clientDialects: ReadonlyArray<{
    readonly nativeBatch?: readonly NativeBatchCapability[];
    readonly clientDialectId: string;
    readonly available: boolean;
    readonly gatewayStatus?: CompiledGatewayStatus;
    readonly unboundCandidateGroupIds?: readonly string[];
    /** Why it cannot serve here, such as `no-qualifying-member`; absent while it can. */
    readonly unavailableReason?: string;
    readonly strategyExplanation?: { readonly members: readonly ExplainedStrategyMember[] };
    readonly readiness?: ModelGroupReadiness;
    readonly candidates: ReadonlyArray<{ readonly modelId: string; readonly groupId: string; readonly available: boolean }>;
  }>;
}

/** The ModelGroup rows of `/v1/compiled/groups`. */
export function parseCompiledModelGroupInventory(json: unknown): ReadonlyArray<CompiledModelGroupInventory> {
  const fail = (): never => { throw new ClientError('unexpected compiled ModelGroup entry shape'); };
  if (!isObject(json) || !Array.isArray(json.model_groups)) return fail();
  const text = (value: unknown) => (typeof value === 'string' ? value : fail());
  return json.model_groups.map((value): CompiledModelGroupInventory => {
    if (!isObject(value) || !isObject(value.strategy) || !Array.isArray(value.clientDialects) || typeof value.enabled !== 'boolean' ||
      typeof value.listed !== 'boolean' || typeof value.maxRequestNativeAttempts !== 'number') return fail();
    return {
      modelGroupId: text(value.modelGroupId),
      publicModelId: text(value.publicModelId),
      enabled: value.enabled,
      listed: value.listed,
      strategy: { id: text(value.strategy.id), version: text(value.strategy.version) },
      maxRequestNativeAttempts: value.maxRequestNativeAttempts,
      fallbackEligibleFailureClasses: strings(value.fallbackEligibleFailureClasses),
      clientDialects: value.clientDialects.map((dialect: unknown) => {
        if (!isObject(dialect) || typeof dialect.available !== 'boolean' || !Array.isArray(dialect.candidates)
          || (dialect.gatewayStatus !== undefined && !isCompiledGatewayStatus(dialect.gatewayStatus))
          || (dialect.unboundCandidateGroupIds !== undefined && (!Array.isArray(dialect.unboundCandidateGroupIds)
            || !dialect.unboundCandidateGroupIds.every((id) => typeof id === 'string')))) return fail();
        return {
          clientDialectId: text(dialect.clientDialectId),
          available: dialect.available,
          ...(dialect.gatewayStatus === undefined ? {} : { gatewayStatus: dialect.gatewayStatus }),
          ...(dialect.unboundCandidateGroupIds === undefined ? {} : { unboundCandidateGroupIds: dialect.unboundCandidateGroupIds }),
          ...(dialect.nativeBatch === undefined ? {} : { nativeBatch: parseNativeBatchCapabilities(dialect.nativeBatch) }),
          ...(typeof dialect.unavailableReason === 'string' ? { unavailableReason: dialect.unavailableReason } : {}),
          ...(dialect.readiness === undefined ? {} : { readiness: parseModelGroupReadiness(dialect.readiness, fail) }),
          ...(dialect.strategyExplanation === undefined ? {} : { strategyExplanation: isObject(dialect.strategyExplanation) && Array.isArray(dialect.strategyExplanation.members)
            ? { members: dialect.strategyExplanation.members.map((member: unknown) => parseExplainedMember(member, fail)) } : fail() }),
          candidates: dialect.candidates.map((candidate: unknown) => {
            if (!isObject(candidate) || typeof candidate.available !== 'boolean') return fail();
            return { modelId: text(candidate.modelId), groupId: text(candidate.groupId), available: candidate.available };
          }),
        };
      }),
    };
  });
}

/** Availability does not override disabled settings or the gateway's API admission. */
export function modelGroupServingLabel(
  modelGroup: Pick<CompiledModelGroupInventory, 'enabled'>,
  dialect: CompiledModelGroupInventory['clientDialects'][number],
): string {
  if (!modelGroup.enabled || dialect.gatewayStatus === 'disabled') return 'disabled';
  if (dialect.gatewayStatus === 'unsupported_by_gateway') return 'not serving (unsupported by gateway)';
  if (dialect.available) return 'serving';
  return `not serving${dialect.unavailableReason === undefined ? '' : ` (${dialect.unavailableReason})`}`;
}

/** A reviewed Group as the installed catalogue supplies it, before any edit. */
export interface CompiledAddressSource {
  readonly groupId: string;
  /** The Group's own address: the model id it was reviewed under. */
  readonly publicModelId: string;
  readonly clientDialectId: string;
  readonly enabled: boolean;
  readonly listed: boolean;
}

/** An operator's order for a Group's providers: it tries them in `providerOrder`. */
export interface CompiledSourceRouting {
  readonly providerOrder: readonly string[];
}

export interface CompiledSourceEdit {
  readonly enabled?: boolean;
  readonly listed?: boolean;
  readonly routing?: CompiledSourceRouting;
}

/** One staged row, checked against the effective values originally shown. */
export interface CompiledToggleChange extends CompiledSourceEdit {
  readonly kind: 'group' | 'modelGroup';
  readonly id: string;
  readonly expected: { readonly enabled: boolean; readonly listed: boolean };
}

/** Maximum rows the atomic toggle endpoint accepts in one publication. */
export const MAX_COMPILED_TOGGLE_CHANGES = 256;

/** Save all staged checkbox edits in one atomic publication. */
export function editCompiledTogglesRequest(changes: readonly CompiledToggleChange[]): RequestSpec {
  if (changes.length === 0) throw new ClientError('Change at least one model setting before saving.');
  if (changes.length > MAX_COMPILED_TOGGLE_CHANGES) throw new ClientError(`Save up to ${MAX_COMPILED_TOGGLE_CHANGES} rows at a time. Undo some changes before saving.`);
  const seen = new Set<string>();
  const rows = changes.map((change) => {
    const id = required(change.id, 'Group id');
    if (change.kind !== 'group' && change.kind !== 'modelGroup') throw new ClientError('Unknown model toggle kind.');
    if (typeof change.expected?.enabled !== 'boolean' || typeof change.expected.listed !== 'boolean') throw new ClientError('Original model settings are required.');
    if ((change.enabled !== undefined && typeof change.enabled !== 'boolean') || (change.listed !== undefined && typeof change.listed !== 'boolean')) throw new ClientError('Model toggle values must be true or false.');
    if (change.enabled === undefined && change.listed === undefined) throw new ClientError('Each model row must change a setting.');
    const key = `${change.kind}\0${id}`;
    if (seen.has(key)) throw new ClientError('Each model row may appear only once.');
    seen.add(key);
    return {
      kind: change.kind,
      id,
      ...(change.enabled === undefined ? {} : { enabled: change.enabled }),
      ...(change.listed === undefined ? {} : { listed: change.listed }),
      expected: { enabled: change.expected.enabled, listed: change.expected.listed },
    };
  });
  return { url: '/control/compiled/toggles', method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify({ changes: rows }) };
}

/** A saved address entry, with its target flattened to the source Group id. */
export interface CompiledAddressEntry {
  readonly target: string | null;
  /** Set, with a null `target`, when the entry points at a ModelGroup. */
  readonly modelGroupId?: string;
  readonly replaces: string | null;
  readonly listed?: boolean;
}

export interface CompiledAddressChange {
  readonly clientDialectId: string;
  readonly address: string;
  /** Null removes the saved entry, restoring the reviewed default. */
  readonly entry: CompiledAddressEntry | null;
}

export type CompiledAddressOrigin = 'reviewed' | 'repointed' | 'released' | 'added';

/** One effective public model id on one dialect. */
export interface CompiledAddressRow {
  readonly clientDialectId: string;
  readonly address: string;
  readonly groupId: string;
  readonly reviewedHolder: string | null;
  /** Null when the address is released, or serves a ModelGroup. */
  readonly sourceGroupId: string | null;
  readonly modelGroupId?: string;
  readonly origin: CompiledAddressOrigin;
  readonly listed?: boolean;
}

export interface CompiledModelGroupMember {
  readonly providers?: readonly string[];
  /** The reviewed Group this member uses for each client dialect. */
  readonly sourceGroupIds: Readonly<Record<string, string>>;
  /** The model variant a quality ranking reads this member's index at. */
  readonly rankingVariantId?: string;
}

/** A declared custom model in a router, served only on its own protocol. */
export interface CompiledCustomModelGroupMember {
  readonly customModel: string;
}

export function isCustomModelGroupMember(member: CompiledModelGroupMember | CompiledCustomModelGroupMember): member is CompiledCustomModelGroupMember {
  return 'customModel' in member;
}

/** An operator ModelGroup as saved: what its editor reads and writes. */
export interface CompiledModelGroupBody {
  readonly providers?: readonly string[];
  readonly strategy: { readonly reviewed: { readonly modelGroupStrategyId: string; readonly modelGroupStrategyVersion: string } } | { readonly operator: string };
  /** In fallback order. */
  readonly members: ReadonlyArray<CompiledModelGroupMember | CompiledCustomModelGroupMember>;
  readonly maxRequestNativeAttempts: number;
  readonly fallbackEligibleFailureClasses: ReadonlyArray<string>;
  readonly enabled: boolean;
  readonly listed: boolean;
}

/** A reviewed or operator ModelGroup, and every id it answers to. */
export interface CompiledModelGroupView {
  readonly modelGroupId: string;
  readonly origin: 'reviewed' | 'operator';
  readonly readOnly?: true;
  readonly enabled: boolean;
  readonly listed: boolean;
  readonly addresses: ReadonlyArray<{ readonly clientDialectId: string; readonly address: string }>;
  /** Why the installed catalogue no longer supports it; no address can target it until it is fixed. */
  readonly stale?: string;
  /** Its custom model members, and why each does not serve now when it does not. */
  readonly customMembers?: ReadonlyArray<CustomMemberStatus>;
}

export interface CustomMemberStatus {
  readonly position: number;
  readonly customModel: string;
  readonly available: boolean;
  readonly reason?: string;
}

function parseCustomMemberStatus(value: unknown, fail: () => never): CustomMemberStatus {
  if (!isObject(value) || typeof value.position !== 'number' || typeof value.customModel !== 'string' || typeof value.available !== 'boolean'
    || (value.reason !== undefined && typeof value.reason !== 'string')) return fail();
  return { position: value.position, customModel: value.customModel, available: value.available, ...(value.reason === undefined ? {} : { reason: value.reason }) };
}

export interface CompiledAddressesView {
  readonly sources: ReadonlyArray<CompiledAddressSource>;
  readonly sourceEdits: Readonly<Record<string, CompiledSourceEdit>>;
  readonly entries: Readonly<Record<string, Readonly<Record<string, CompiledAddressEntry>>>>;
  readonly addresses: ReadonlyArray<CompiledAddressRow>;
  readonly problems: ReadonlyArray<string>;
  readonly modelGroups: ReadonlyArray<CompiledModelGroupView>;
  readonly modelGroupBodies: Readonly<Record<string, CompiledModelGroupBody>>;
  /** What the saved publication serves, worked out as an edit's preview is. */
  readonly serving: CompiledGroupReach;
}

const ORIGINS: ReadonlyArray<CompiledAddressOrigin> = ['reviewed', 'repointed', 'released', 'added'];

export function parseCompiledAddresses(json: unknown): CompiledAddressesView {
  const shape = 'unexpected /control/compiled/addresses response shape';
  const fail = (): never => { throw new ClientError(shape); };
  const optionalString = (value: unknown) => (value === null || typeof value === 'string' ? value : fail());
  if (!isObject(json) || !Array.isArray(json.sources) || !isObject(json.intent) || !Array.isArray(json.addresses) ||
    !Array.isArray(json.problems)) throw new ClientError(shape);
  const intent = json.intent;
  if (!isObject(intent.sourceEdits) || !isObject(intent.addresses)) fail();
  const sources = (json.sources as unknown[]).map((value): CompiledAddressSource => {
    if (!isObject(value) || typeof value.groupId !== 'string' || typeof value.publicModelId !== 'string' ||
      typeof value.clientDialectId !== 'string' || typeof value.enabled !== 'boolean' || typeof value.listed !== 'boolean') fail();
    const source = value as Record<string, unknown>;
    return { groupId: source.groupId as string, publicModelId: source.publicModelId as string, clientDialectId: source.clientDialectId as string,
      enabled: source.enabled as boolean, listed: source.listed as boolean };
  });
  const sourceEdits = Object.fromEntries(Object.entries(intent.sourceEdits as Record<string, unknown>).map(([groupId, edit]) => {
    if (!isObject(edit)) fail();
    const record = edit as Record<string, unknown>;
    const routing = record.routing;
    return [groupId, {
      ...(typeof record.enabled === 'boolean' ? { enabled: record.enabled } : {}),
      ...(typeof record.listed === 'boolean' ? { listed: record.listed } : {}),
      ...(isObject(routing) && Array.isArray(routing.providerOrder) ? { routing: { providerOrder: strings(routing.providerOrder) } } : {}),
    }];
  }));
  const entries = Object.fromEntries(Object.entries(intent.addresses as Record<string, unknown>).map(([clientDialectId, dialect]) => {
    if (!isObject(dialect)) fail();
    return [clientDialectId, Object.fromEntries(Object.entries(dialect as Record<string, unknown>).map(([address, raw]) => {
      if (!isObject(raw)) fail();
      const entry = raw as Record<string, unknown>;
      const modelGroupId = isObject(entry.target) && typeof entry.target.modelGroupId === 'string' ? entry.target.modelGroupId : undefined;
      const target = entry.target === null || modelGroupId !== undefined ? null
        : isObject(entry.target) && typeof entry.target.sourceGroupId === 'string' ? entry.target.sourceGroupId : fail();
      return [address, {
        target,
        ...(modelGroupId === undefined ? {} : { modelGroupId }),
        replaces: optionalString(entry.replaces),
        ...(typeof entry.listed === 'boolean' ? { listed: entry.listed } : {}),
      }];
    }))];
  }));
  const addresses = (json.addresses as unknown[]).map((value): CompiledAddressRow => {
    if (!isObject(value) || typeof value.clientDialectId !== 'string' || typeof value.address !== 'string' || typeof value.groupId !== 'string' ||
      !ORIGINS.includes(value.origin as CompiledAddressOrigin)) fail();
    const row = value as Record<string, unknown>;
    return {
      clientDialectId: row.clientDialectId as string, address: row.address as string, groupId: row.groupId as string,
      reviewedHolder: optionalString(row.reviewedHolder), sourceGroupId: optionalString(row.sourceGroupId),
      ...(typeof row.modelGroupId === 'string' ? { modelGroupId: row.modelGroupId } : {}),
      origin: row.origin as CompiledAddressOrigin, ...(typeof row.listed === 'boolean' ? { listed: row.listed } : {}),
    };
  });
  const problems = (json.problems as unknown[]).map((problem) => (typeof problem === 'string' ? problem : fail()));
  const modelGroups = Array.isArray(json.modelGroups) ? json.modelGroups.map((value: unknown): CompiledModelGroupView => {
    if (!isObject(value) || typeof value.modelGroupId !== 'string' || (value.origin !== 'reviewed' && value.origin !== 'operator') ||
      typeof value.enabled !== 'boolean' || typeof value.listed !== 'boolean' || !Array.isArray(value.addresses)) fail();
    const row = value as Record<string, unknown>;
    return {
      modelGroupId: row.modelGroupId as string, origin: row.origin as 'reviewed' | 'operator', enabled: row.enabled as boolean, listed: row.listed as boolean,
      addresses: (row.addresses as unknown[]).map((entry) => (isObject(entry) && typeof entry.clientDialectId === 'string' && typeof entry.address === 'string'
        ? { clientDialectId: entry.clientDialectId, address: entry.address } : fail())),
      ...(typeof row.stale === 'string' ? { stale: row.stale } : {}),
      ...(row.readOnly === true ? { readOnly: true } : {}),
      ...(row.customMembers === undefined ? {} : { customMembers: Array.isArray(row.customMembers) ? row.customMembers.map((entry) => parseCustomMemberStatus(entry, fail)) : fail() }),
    };
  }) : fail();
  const bodies = intent.modelGroups === undefined ? {} : isObject(intent.modelGroups) ? intent.modelGroups : fail();
  const modelGroupBodies = Object.fromEntries(Object.entries(bodies).map(([modelGroupId, body]) => [modelGroupId, parseModelGroupBody(body, fail)]));
  const serving = isObject(json.serving) ? parseCompiledGroupReach(json.serving) : fail();
  return { sources, sourceEdits, entries, addresses, problems, modelGroups, modelGroupBodies, serving };
}

export interface EffectiveCompiledSource extends CompiledAddressSource {
  /** Every public model id this Group answers to on its dialect; empty when it is not callable. */
  readonly addresses: ReadonlyArray<string>;
}

/** Each reviewed Group as it is served once the saved edits apply. */
export function effectiveCompiledSources(view: CompiledAddressesView): ReadonlyArray<EffectiveCompiledSource> {
  return view.sources.map((source) => {
    const edit = Object.hasOwn(view.sourceEdits, source.groupId) ? view.sourceEdits[source.groupId]! : {};
    const enabled = edit.enabled ?? source.enabled;
    return {
      ...source,
      enabled,
      listed: enabled && (edit.listed ?? source.listed),
      addresses: view.addresses.filter((row) => row.sourceGroupId === source.groupId).map((row) => row.address),
    };
  });
}

/** One public model id across every dialect, side by side: addresses are per client dialect. */
export interface CompiledIdRow {
  readonly address: string;
  readonly clientDialects: Readonly<Record<string, CompiledAddressRow>>;
}

/** Whether a model id is one the Models page filter asks for: a case-blind part of it, or no filter at all. */
export function modelIdMatches(id: string, filter: string): boolean {
  const wanted = filter.trim().toLowerCase();
  return wanted === '' || id.toLowerCase().includes(wanted);
}

export function compiledIdTable(view: CompiledAddressesView): ReadonlyArray<CompiledIdRow> {
  const byAddress = new Map<string, Record<string, CompiledAddressRow>>();
  for (const row of view.addresses) {
    const clientDialects = byAddress.get(row.address) ?? {};
    byAddress.set(row.address, { ...clientDialects, [row.clientDialectId]: row });
  }
  return [...byAddress.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([address, clientDialects]) => ({ address, clientDialects }));
}

/** What an address can reach: a source Group by id, a ModelGroup, or nothing. */
export type CompiledAddressTarget = string | { readonly modelGroupId: string } | null;

const MODEL_GROUP_CHOICE = 'modelgroup:';

/** A select option's value for a target; Group and ModelGroup ids are slugs, so the prefix cannot collide. */
export function addressTargetChoice(target: CompiledAddressTarget): string {
  return target === null ? '' : typeof target === 'string' ? target : `${MODEL_GROUP_CHOICE}${target.modelGroupId}`;
}

export function parseAddressTargetChoice(value: string): CompiledAddressTarget {
  const choice = value.trim();
  if (choice === '') return null;
  return choice.startsWith(MODEL_GROUP_CHOICE) ? { modelGroupId: choice.slice(MODEL_GROUP_CHOICE.length) } : choice;
}

/** What `row` reaches now, as a target. */
export function currentAddressTarget(row: CompiledAddressRow): CompiledAddressTarget {
  return row.modelGroupId !== undefined ? { modelGroupId: row.modelGroupId } : row.sourceGroupId;
}

function addressEntry(target: Exclude<CompiledAddressTarget, null>, replaces: string | null, listed?: boolean): CompiledAddressEntry {
  // A ModelGroup's listing is its own, so its address takes none.
  return typeof target === 'string'
    ? { target, replaces, ...(listed === undefined ? {} : { listed }) }
    : { target: null, modelGroupId: target.modelGroupId, replaces };
}

/** Point an existing address at a Group or ModelGroup, or at none; its reviewed holder itself restores it. */
export function pointAddressChange(row: CompiledAddressRow, target: CompiledAddressTarget): CompiledAddressChange {
  const id = target === null ? null : typeof target === 'string' ? target : target.modelGroupId;
  if (id !== null && id === row.reviewedHolder) return { clientDialectId: row.clientDialectId, address: row.address, entry: null };
  if (target === null && row.reviewedHolder === null) return { clientDialectId: row.clientDialectId, address: row.address, entry: null };
  return {
    clientDialectId: row.clientDialectId,
    address: row.address,
    entry: target === null ? { target: null, replaces: row.reviewedHolder } : addressEntry(target, row.reviewedHolder, row.listed),
  };
}

/**
 * The rows one re-point of `row` covers. An id that names a ModelGroup for any
 * client dialect may name nothing else for another, so the gateway accepts a move
 * away from it only for every client dialect at once.
 */
export function repointRows(view: CompiledAddressesView, row: CompiledAddressRow): ReadonlyArray<CompiledAddressRow> {
  const sharing = view.addresses.filter((other) => other.address === row.address);
  if (!sharing.some((other) => other.modelGroupId !== undefined)) return [row];
  return sharing.sort((left, right) => left.clientDialectId.localeCompare(right.clientDialectId));
}

/** Re-point each row whose client dialect has a new choice, in one publication. */
export function repointAddressChanges(
  rows: ReadonlyArray<CompiledAddressRow>,
  choices: Readonly<Record<string, string>>,
): ReadonlyArray<CompiledAddressChange> {
  const changes = rows.flatMap((row) => {
    const choice = Object.hasOwn(choices, row.clientDialectId) ? choices[row.clientDialectId]! : addressTargetChoice(currentAddressTarget(row));
    const target = parseAddressTargetChoice(choice);
    return addressTargetChoice(target) === addressTargetChoice(currentAddressTarget(row)) ? [] : [pointAddressChange(row, target)];
  });
  if (changes.length === 0) throw new ClientError('choose something this id does not already reach');
  return changes;
}

/** Give the Group at `row` a new public model id instead of this one, in one publication. */
export function renameAddressChanges(view: CompiledAddressesView, row: CompiledAddressRow, address: string): ReadonlyArray<CompiledAddressChange> {
  const next = address.trim();
  if (next === '' || next === row.address) throw new ClientError('enter a different public model id');
  if (row.sourceGroupId === null) throw new ClientError('a released address serves no Group to rename');
  const existing = view.addresses.find((other) => other.clientDialectId === row.clientDialectId && other.address === next);
  if (existing === undefined) {
    return [pointAddressChange(row, null), { clientDialectId: row.clientDialectId, address: next, entry: { target: row.sourceGroupId, replaces: null } }];
  }
  if (currentAddressTarget(existing) !== null) {
    throw new ClientError(`${next} already reaches something on ${row.clientDialectId}; use Change routing on ${next} instead`);
  }
  // A released id keeps its reviewed holder, which the new entry must name.
  return [pointAddressChange(row, null), pointAddressChange(existing, row.sourceGroupId)];
}

/** A new public model id; each chosen dialect names the Group it reaches there. */
export function addAddressChanges(address: string, targets: Readonly<Record<string, string>>): ReadonlyArray<CompiledAddressChange> {
  const id = required(address, 'public model id');
  const changes = Object.entries(targets).flatMap(([clientDialectId, choice]) => {
    const target = parseAddressTargetChoice(choice);
    return target === null ? [] : [{ clientDialectId, address: id, entry: addressEntry(target, null) }];
  });
  if (changes.length === 0) throw new ClientError('choose a model or router on at least one client dialect');
  return changes;
}

function parseModelGroupBody(value: unknown, fail: () => never): CompiledModelGroupBody {
  if (!isObject(value) || !isObject(value.strategy) || Object.keys(value.strategy).length !== 1 || !Array.isArray(value.members) ||
    typeof value.maxRequestNativeAttempts !== 'number' || typeof value.enabled !== 'boolean' || typeof value.listed !== 'boolean') return fail();
  let strategy: CompiledModelGroupBody['strategy'];
  if (typeof value.strategy.operator === 'string') strategy = { operator: value.strategy.operator };
  else if (isObject(value.strategy.reviewed) && typeof value.strategy.reviewed.modelGroupStrategyId === 'string' && typeof value.strategy.reviewed.modelGroupStrategyVersion === 'string') {
    strategy = { reviewed: { modelGroupStrategyId: value.strategy.reviewed.modelGroupStrategyId, modelGroupStrategyVersion: value.strategy.reviewed.modelGroupStrategyVersion } };
  } else return fail();
  return {
    strategy,
    ...(value.providers === undefined ? {} : { providers: strings(value.providers) }),
    members: value.members.map((member: unknown): CompiledModelGroupMember | CompiledCustomModelGroupMember => {
      if (isObject(member) && typeof member.customModel === 'string') return { customModel: member.customModel };
      if (!isObject(member) || !isObject(member.sourceGroupIds)) return fail();
      const { rankingVariantId } = member;
      if (rankingVariantId !== undefined && typeof rankingVariantId !== 'string') return fail();
      return {
        ...(member.providers === undefined ? {} : { providers: strings(member.providers) }),
        sourceGroupIds: Object.fromEntries(Object.entries(member.sourceGroupIds)
          .map(([clientDialectId, groupId]) => [clientDialectId, typeof groupId === 'string' ? groupId : fail()])),
        ...(rankingVariantId === undefined ? {} : { rankingVariantId }),
      };
    }),
    maxRequestNativeAttempts: value.maxRequestNativeAttempts,
    fallbackEligibleFailureClasses: strings(value.fallbackEligibleFailureClasses),
    enabled: value.enabled,
    listed: value.listed,
  };
}

export interface ModelGroupFormMember {
  /** Set for a custom model member, which names no Group. */
  readonly customModel?: string;
  readonly providers?: readonly string[];
  /** Each client dialect mapped to the Group chosen for it, or '' for none. */
  readonly groups: Readonly<Record<string, string>>;
  /** The variant a quality ranking reads this member's Intelligence Index at. */
  readonly rankingVariantId?: string;
}

/** The router drawer's fields, as it holds them. */
export interface ModelGroupForm {
  readonly providers?: readonly string[];
  readonly strategy: CompiledModelGroupBody['strategy'];
  /** In fallback order. */
  readonly members: ReadonlyArray<ModelGroupFormMember>;
  /** Whether the chosen strategy ranks each member by its variant; without it, no variant is sent. */
  readonly needsRankingVariant: boolean;
  readonly failureClasses: ReadonlyArray<string>;
  readonly maxRequestNativeAttempts: number;
  readonly enabled: boolean;
  readonly listed: boolean;
}

/** A saved member as the editor holds it. */
export function modelGroupFormMember(member: CompiledModelGroupMember | CompiledCustomModelGroupMember): ModelGroupFormMember {
  if (isCustomModelGroupMember(member)) return { groups: {}, customModel: member.customModel };
  return { groups: member.sourceGroupIds, ...(member.providers === undefined ? {} : { providers: [...member.providers] }), ...(member.rankingVariantId === undefined ? {} : { rankingVariantId: member.rankingVariantId }) };
}

/** The body a PUT sends; the gateway checks it against its catalogue and names what to fix. */
export function modelGroupBody(form: ModelGroupForm): CompiledModelGroupBody {
  const members = form.members.map((member): CompiledModelGroupMember | CompiledCustomModelGroupMember => member.customModel !== undefined ? { customModel: member.customModel } : ({
    ...(member.providers === undefined ? {} : { providers: [...member.providers] }),
    sourceGroupIds: Object.fromEntries(Object.entries(member.groups)
      .filter(([, groupId]) => groupId.trim() !== '')
      .map(([clientDialectId, groupId]) => [clientDialectId, groupId.trim()])),
    ...(!form.needsRankingVariant || member.rankingVariantId === undefined ? {} : { rankingVariantId: member.rankingVariantId }),
  }));
  if (members.length === 0) throw new ClientError('add at least one model');
  const empty = members.findIndex((member) => !isCustomModelGroupMember(member) && Object.keys(member.sourceGroupIds).length === 0);
  if (empty >= 0) throw new ClientError(`model ${empty + 1} names no Group on any client dialect; remove it`);
  if (!Number.isInteger(form.maxRequestNativeAttempts) || form.maxRequestNativeAttempts < 1 || form.maxRequestNativeAttempts > 16) {
    throw new ClientError('the attempt budget must be a whole number from 1 to 16');
  }
  return {
    strategy: 'operator' in form.strategy ? { operator: form.strategy.operator } : { reviewed: { ...form.strategy.reviewed } },
    ...(form.providers === undefined ? {} : { providers: [...form.providers] }),
    members,
    maxRequestNativeAttempts: form.maxRequestNativeAttempts,
    fallbackEligibleFailureClasses: [...form.failureClasses],
    enabled: form.enabled,
    listed: form.enabled && form.listed,
  };
}

export function putCompiledModelGroupRequest(modelGroupId: string, body: CompiledModelGroupBody): RequestSpec {
  return {
    url: `/control/compiled/model-groups/${encodeURIComponent(required(modelGroupId, 'router id'))}`,
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  };
}

/** A benchmarked variant of a model, such as a reasoning effort, that a ranking can read its measured facts at. */
export interface RankingVariant {
  readonly variantId: string;
  readonly effort: string | null;
  readonly reasoning: boolean;
  /** Null when the catalogue publishes no index for this variant. */
  readonly intelligenceIndex: { readonly value: number; readonly estimated: boolean } | null;
  /** Null when the catalogue publishes no cost per task for this variant. */
  readonly costPerTask: { readonly usd: string } | null;
  /** Null when the catalogue publishes no time per task for this variant. */
  readonly timePerTask: { readonly seconds: number } | null;
}

/** Local admitted-binding readiness and an engine-projected baseline pick, never request admission. */
export interface ModelGroupReadiness {
  readonly candidates: readonly { readonly modelId: string; readonly groupId: string; readonly available: boolean; readonly reason?: string }[];
  readonly pick?: string;
}

function parseModelGroupReadiness(value: unknown, fail: () => never): ModelGroupReadiness {
  if (!isObject(value) || !Array.isArray(value.candidates) || (value.pick !== undefined && typeof value.pick !== 'string')) return fail();
  return { ...(value.pick === undefined ? {} : { pick: value.pick }), candidates: value.candidates.map((candidate: unknown) => {
    if (!isObject(candidate) || typeof candidate.modelId !== 'string' || typeof candidate.groupId !== 'string' || typeof candidate.available !== 'boolean'
      || (candidate.reason !== undefined && typeof candidate.reason !== 'string')) return fail();
    return { modelId: candidate.modelId, groupId: candidate.groupId, available: candidate.available,
      ...(candidate.reason === undefined ? {} : { reason: candidate.reason }) };
  }) };
}

/** What the gateway says a router's draft would do, before it is saved. */
export interface ModelGroupPreview {
  readonly strategyTree?: unknown;
  readonly selection: 'ordered' | 'custom' | 'price' | 'intelligence' | 'cost-per-task' | 'time-per-task';
  /** Why the gateway could not attach a callable address to this draft. */
  readonly addressProblem?: string;
  readonly readiness?: readonly (ModelGroupReadiness & { readonly clientDialectId: string })[];
  /** One per member, in the order sent: the model its Groups serve, and that model's benchmarked variants. */
  readonly members: ReadonlyArray<{ readonly modelId: string; readonly displayName: string; readonly rankingVariants: ReadonlyArray<RankingVariant>;
    readonly releaseSlug?: string;
    readonly publicModelIds: Readonly<Record<string, string>>;
    readonly rankingPrice?: number; readonly rankingVariantId?: string; readonly sourceGroupIds: Readonly<Record<string, string>>;
    readonly providerAllowed: boolean; readonly permittedProviders: readonly string[] }>;
  /** Custom model members, which `members` leaves out; each ranks in `explanation` as its `modelId`. */
  readonly customMembers?: ReadonlyArray<CustomMemberStatus & { readonly modelId: string }>;
  /** Provider-permitted members, joined to `members` by model identity, never by array index. */
  readonly explanation: { readonly members: ReadonlyArray<ExplainedStrategyMember> };
}

/** A router's body checked and ranked by the gateway, never saved. */
export function previewCompiledModelGroupRequest(body: CompiledModelGroupBody | { readonly modelGroupId: string }): RequestSpec {
  return { url: '/control/compiled/model-groups/preview', method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) };
}

export function parseModelGroupPreview(json: unknown): ModelGroupPreview {
  const fail = (): never => { throw new ClientError('unexpected /control/compiled/model-groups/preview response shape'); };
  if (!isObject(json) || !Array.isArray(json.members) || !isObject(json.explanation) || !Array.isArray(json.explanation.members)) return fail();
  if (typeof json.selection !== 'string' || !['ordered', 'custom', 'price', 'intelligence', 'cost-per-task', 'time-per-task'].includes(json.selection)) return fail();
  if (json.addressProblem !== undefined && typeof json.addressProblem !== 'string') return fail();
  return {
    selection: json.selection as ModelGroupPreview['selection'],
    ...(json.strategyTree === undefined ? {} : { strategyTree: json.strategyTree }),
    ...(json.addressProblem === undefined ? {} : { addressProblem: json.addressProblem }),
    ...(json.readiness === undefined ? {} : { readiness: Array.isArray(json.readiness) ? json.readiness.map((row: unknown) => {
      if (!isObject(row) || typeof row.clientDialectId !== 'string') return fail();
      return { ...parseModelGroupReadiness(row, fail), clientDialectId: row.clientDialectId };
    }) : fail() }),
    members: json.members.map((member: unknown) => {
      if (!isObject(member) || typeof member.modelId !== 'string' || typeof member.displayName !== 'string' || !Array.isArray(member.rankingVariants)
        || typeof member.providerAllowed !== 'boolean' || !isObject(member.sourceGroupIds)
        || !isObject(member.publicModelIds) || Array.isArray(member.publicModelIds) || !Object.values(member.publicModelIds).every((id) => typeof id === 'string')
        || !Object.values(member.sourceGroupIds).every((id) => typeof id === 'string')
        || (member.rankingVariantId !== undefined && typeof member.rankingVariantId !== 'string')) return fail();
      return {
        modelId: member.modelId,
        displayName: member.displayName,
        ...(typeof member.releaseSlug === 'string' ? { releaseSlug: member.releaseSlug } : {}),
        publicModelIds: member.publicModelIds as Record<string, string>,
        providerAllowed: member.providerAllowed,
        permittedProviders: strings(member.permittedProviders),
        ...(member.rankingPrice === undefined ? {} : { rankingPrice: typeof member.rankingPrice === 'number' && Number.isFinite(member.rankingPrice) ? member.rankingPrice : fail() }),
        sourceGroupIds: member.sourceGroupIds as Record<string, string>,
        ...(member.rankingVariantId === undefined ? {} : { rankingVariantId: member.rankingVariantId }),
        rankingVariants: member.rankingVariants.map((variant: unknown): RankingVariant => {
          if (!isObject(variant) || typeof variant.variantId !== 'string' || typeof variant.reasoning !== 'boolean'
            || (variant.effort !== null && typeof variant.effort !== 'string')) return fail();
          const index = variant.intelligenceIndex;
          if (index !== null && (!isObject(index) || typeof index.value !== 'number' || !Number.isFinite(index.value) || typeof index.estimated !== 'boolean')) return fail();
          const cost = variant.costPerTask, time = variant.timePerTask;
          if (cost !== null && (!isObject(cost) || typeof cost.usd !== 'string' || !Number.isFinite(Number(cost.usd)))) return fail();
          if (time !== null && (!isObject(time) || typeof time.seconds !== 'number' || !Number.isFinite(time.seconds))) return fail();
          return {
            variantId: variant.variantId,
            effort: variant.effort,
            reasoning: variant.reasoning,
            intelligenceIndex: index === null ? null : { value: index.value as number, estimated: index.estimated as boolean },
            costPerTask: cost === null ? null : { usd: cost.usd as string },
            timePerTask: time === null ? null : { seconds: time.seconds as number },
          };
        }),
      };
    }),
    ...(json.customMembers === undefined ? {} : { customMembers: Array.isArray(json.customMembers) ? json.customMembers.map((member: unknown) => {
      if (!isObject(member) || typeof member.modelId !== 'string') return fail();
      return { ...parseCustomMemberStatus(member, fail), modelId: member.modelId };
    }) : fail() }),
    explanation: { members: json.explanation.members.map((member: unknown) => parseExplainedMember(member, fail)) },
  };
}

export function deleteCompiledModelGroupRequest(modelGroupId: string): RequestSpec {
  return del(`/control/compiled/model-groups/${encodeURIComponent(modelGroupId)}`);
}

/** A reviewed ModelGroup takes enabled and listed only. */
export function editReviewedModelGroupRequest(modelGroupId: string, patch: CompiledSourceEdit): RequestSpec {
  if (patch.enabled === undefined && patch.listed === undefined) throw new ClientError('a router edit must change something');
  return {
    url: `/control/compiled/model-group-edits/${encodeURIComponent(modelGroupId)}`,
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify(patch),
  };
}

/** What a set of address changes does, in the words the confirmation shows. */
export interface CompiledAddressImpact {
  readonly lines: ReadonlyArray<string>;
  /** Groups a change leaves with no address on their dialect: not callable. */
  readonly unaddressed: ReadonlyArray<string>;
  /** Groups a change leaves with no address that still serve through a ModelGroup or fallback. */
  readonly memberOnly: ReadonlyArray<string>;
  /** Changed ids that will reach different models on different dialects. */
  readonly crossDialect: ReadonlyArray<string>;
}

/** `preview` is the gateway's dry run of these changes: which Groups stay reachable is the gateway's answer, not a guess. */
export function compiledAddressImpact(
  view: CompiledAddressesView,
  changes: ReadonlyArray<CompiledAddressChange>,
  preview: CompiledGroupReach,
): CompiledAddressImpact {
  const key = (clientDialectId: string, address: string) => `${clientDialectId}\0${address}`;
  const sources = new Map(view.sources.map((source) => [source.groupId, source]));
  const model = (groupId: string | null) => (groupId === null ? 'nothing' : sources.get(groupId)?.publicModelId ?? groupId);
  // What an address reaches: a source Group id, or a router's label.
  const reached = (target: { readonly modelGroupId?: string }, groupId: string | null) =>
    target.modelGroupId === undefined ? groupId : `router ${JSON.stringify(target.modelGroupId)}`;
  const before = new Map(view.addresses.map((row) => [key(row.clientDialectId, row.address), row]));
  const after = new Map([...before].map(([k, row]) => [k, reached(row, row.sourceGroupId)]));
  for (const change of changes) {
    const current = before.get(key(change.clientDialectId, change.address));
    const holder = current?.reviewedHolder ?? null;
    const target = change.entry === null
      ? reached(holder !== null && view.modelGroups.some((group) => group.modelGroupId === holder) ? { modelGroupId: holder } : {}, holder)
      : reached(change.entry, change.entry.target);
    if (change.entry === null && current?.reviewedHolder === null) after.delete(key(change.clientDialectId, change.address));
    else after.set(key(change.clientDialectId, change.address), target);
  }
  const lines = changes.map((change) => {
    const row = before.get(key(change.clientDialectId, change.address));
    const was = row === undefined ? null : reached(row, row.sourceGroupId);
    const now = after.get(key(change.clientDialectId, change.address)) ?? null;
    const id = `${change.address} on ${change.clientDialectId}`;
    if (was === now) return `${id} keeps reaching ${model(now)}.`;
    if (was === null) return `${id} will reach ${model(now)}.`;
    if (now === null) return `${id} stops reaching ${model(was)} and answers nothing.`;
    return `${id} stops reaching ${model(was)} and reaches ${model(now)}.`;
  });
  // Only the Groups this change takes an id from are worth naming.
  const touched = [...new Set(changes.flatMap((change) => {
    const was = before.get(key(change.clientDialectId, change.address))?.sourceGroupId;
    return was === null || was === undefined ? [] : [was];
  }))];
  const unaddressed = touched.filter((groupId) => groupReach(preview, groupId).kind === 'not-callable')
    .map((groupId) => `${model(groupId)} (${groupId})`);
  const memberOnly = touched.flatMap((groupId) => {
    const status = groupReach(preview, groupId);
    return status.kind === 'member-only' ? [`${model(groupId)} (${groupId}) keeps serving only through ${status.usedBy.join(', ')}.`] : [];
  });
  const changed = new Set(changes.map((change) => change.address));
  const crossDialect = [...changed].flatMap((address) => {
    const reached = [...after].filter(([k, target]) => k.endsWith(`\0${address}`) && target !== null)
      .map(([k, target]) => [k.slice(0, k.indexOf('\0')), model(target)] as const);
    return new Set(reached.map(([, reachedModel]) => reachedModel)).size > 1
      ? [`${address} will mean different models on different client dialects: ${reached.map(([clientDialectId, reachedModel]) => `${reachedModel} on ${clientDialectId}`).join(', ')}.`]
      : [];
  });
  return { lines, unaddressed, memberOnly, crossDialect };
}

/** What a gateway lets the operator edit, as its capabilities document says. */
export interface CompiledCapabilities {
  readonly addresses: boolean;
  readonly modelGroups: boolean;
  readonly customModels: boolean;
  readonly modelGroupStrategies: ReadonlyArray<CompiledModelGroupStrategy>;
  readonly operatorStrategies?: OperatorStrategiesView;
  readonly failureClasses: ReadonlyArray<string>;
  readonly clientDialects: ReadonlyArray<string>;
  /** Present exactly when `customModels` is true. */
  readonly customModelPolicy?: {
    readonly allowPrivateNetworkOrigins: boolean;
    readonly credentialSources: ReadonlyArray<'environment' | 'custody'>;
    /** The gateway's credential name rule, held here before a declaration is sent. */
    readonly credentialPrefix: string;
    readonly protocols: ReadonlyArray<CustomModelProtocol>;
    readonly messagesApiVersion: string;
  };
}

/** One member of a strategy's ranking: its position when kept, or why it is left out. */
export interface ExplainedStrategyMember {
  readonly rankingVariantId?: string;
  readonly model: string;
  readonly outcome: 'ranked' | 'excluded';
  readonly position?: number;
  readonly rule?: string;
  readonly reason?: string;
  readonly detail?: string;
  readonly fact?: string;
  readonly actual?: number;
  readonly test?: unknown;
  readonly metrics?: unknown;
}

export interface OperatorStrategiesView {
  readonly language: string;
  readonly fields: ReadonlyArray<{ readonly name: string; readonly type: string; readonly minimum: number; readonly maximum: number }>;
  readonly comparisons: ReadonlyArray<string>;
  readonly sortFields: ReadonlyArray<string>;
  readonly metrics: ReadonlyArray<string>;
  readonly definitions: ReadonlyArray<{
    readonly id: string;
    readonly digest?: string;
    readonly tree?: unknown;
    readonly errors: ReadonlyArray<{ readonly path: string; readonly code: string; readonly message: string }>;
    readonly modelGroups: ReadonlyArray<{
      readonly id: string;
      readonly available: boolean;
      readonly problem?: string;
      readonly explanation?: { readonly members: ReadonlyArray<ExplainedStrategyMember> };
    }>;
  }>;
}

function parseExplainedMember(member: unknown, fail: () => never): ExplainedStrategyMember {
  const text = (value: unknown) => typeof value === 'string' ? value : fail();
  const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : fail();
  if (!isObject(member) || (member.outcome !== 'ranked' && member.outcome !== 'excluded')) return fail();
  return { model: text(member.model), outcome: member.outcome,
    ...(member.rankingVariantId === undefined ? {} : { rankingVariantId: text(member.rankingVariantId) }),
    ...(member.position === undefined ? {} : { position: number(member.position) }),
    ...(member.rule === undefined ? {} : { rule: text(member.rule) }),
    ...(member.reason === undefined ? {} : { reason: text(member.reason) }),
    ...(member.detail === undefined ? {} : { detail: text(member.detail) }),
    ...(member.fact === undefined ? {} : { fact: text(member.fact) }),
    ...(member.actual === undefined ? {} : { actual: number(member.actual) }),
    ...(member.test === undefined ? {} : { test: member.test }), ...(member.metrics === undefined ? {} : { metrics: member.metrics }),
  };
}

function parseOperatorStrategies(value: unknown): OperatorStrategiesView {
  const fail = (): never => { throw new ClientError('unexpected operator strategies shape'); };
  const text = (value: unknown) => typeof value === 'string' ? value : fail();
  const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : fail();
  const array = (value: unknown) => Array.isArray(value) ? value as unknown[] : fail();
  const strings = (value: unknown) => array(value).map(text);
  if (!isObject(value) || value.language !== 'strategy-tree.v1') return fail();
  return {
    language: value.language,
    fields: array(value.fields).map((field) => {
      if (!isObject(field)) return fail();
      return { name: text(field.name), type: text(field.type), minimum: number(field.minimum), maximum: number(field.maximum) };
    }),
    comparisons: strings(value.comparisons), sortFields: strings(value.sortFields), metrics: strings(value.metrics),
    definitions: array(value.definitions).map((definition) => {
      if (!isObject(definition) || (definition.tree !== undefined && !isObject(definition.tree))) return fail();
      return { id: text(definition.id), ...(definition.digest === undefined ? {} : { digest: text(definition.digest) }), ...(definition.tree === undefined ? {} : { tree: definition.tree }),
        errors: array(definition.errors).map((error) => {
          if (!isObject(error)) return fail();
          return { path: text(error.path), code: text(error.code), message: text(error.message) };
        }),
        modelGroups: array(definition.modelGroups).map((group) => {
          if (!isObject(group) || typeof group.available !== 'boolean') return fail();
          const explanation = group.explanation;
          if (explanation !== undefined && !isObject(explanation)) return fail();
          return { id: text(group.id), available: group.available,
            ...(group.problem === undefined ? {} : { problem: text(group.problem) }),
            ...(explanation === undefined ? {} : { explanation: { members: array(explanation.members).map((member) => parseExplainedMember(member, fail)) } }),
          };
        }),
      };
    }),
  };
}

export interface CompiledModelGroupStrategy {
  readonly id: string;
  readonly version: string;
  /** Ranks by reviewed prices or quality index, which the gateway may not have installed. */
  readonly needsMetadata: boolean;
  /** Whether it ranks each member by a variant the member must name. */
  readonly needsRankingVariant: boolean;
  readonly maximumNativeAttempts: number;
}

/** Every flag off: what the page assumes until the gateway's capabilities document loads. */
export const READ_ONLY_CAPABILITIES: CompiledCapabilities = {
  addresses: false,
  modelGroups: false,
  customModels: false,
  modelGroupStrategies: [],
  failureClasses: [],
  clientDialects: [],
};

export function compiledCapabilitiesRequest(): RequestSpec {
  return get('/control/compiled/capabilities');
}

export function parseCompiledCapabilities(json: unknown): CompiledCapabilities {
  const shape = 'unexpected /control/compiled/capabilities response shape';
  if (!isObject(json) || json.schema !== 'compiled-admin-capabilities.v1') throw new ClientError(shape);
  const flag = (name: string): boolean => {
    const value = json[name];
    if (typeof value !== 'boolean') throw new ClientError(shape);
    return value;
  };
  const stringList = (name: string): ReadonlyArray<string> => {
    const value = json[name];
    if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) throw new ClientError(shape);
    return value;
  };
  const strategies = json.modelGroupStrategies;
  if (!Array.isArray(strategies)) throw new ClientError(shape);
  const policy = json.customModelPolicy;
  if (policy === undefined && flag('customModels')) throw new ClientError(shape);
  if (policy !== undefined && (!isObject(policy) || typeof policy.allowPrivateNetworkOrigins !== 'boolean' ||
    !Array.isArray(policy.credentialSources) || typeof policy.credentialPrefix !== 'string' ||
    !Array.isArray(policy.protocols) || !policy.protocols.every(isCustomModelProtocol) ||
    typeof policy.messagesApiVersion !== 'string' || policy.messagesApiVersion.length === 0)) throw new ClientError(shape);
  return {
    addresses: flag('addresses'),
    modelGroups: flag('modelGroups'),
    customModels: flag('customModels'),
    modelGroupStrategies: strategies.map((strategy: unknown): CompiledModelGroupStrategy => {
      if (!isObject(strategy) || typeof strategy.id !== 'string' || typeof strategy.version !== 'string' ||
        typeof strategy.needsMetadata !== 'boolean' || typeof strategy.needsRankingVariant !== 'boolean' || typeof strategy.maximumNativeAttempts !== 'number') throw new ClientError(shape);
      return { id: strategy.id, version: strategy.version, needsMetadata: strategy.needsMetadata, needsRankingVariant: strategy.needsRankingVariant, maximumNativeAttempts: strategy.maximumNativeAttempts };
    }),
    ...(json.operatorStrategies === undefined ? {} : { operatorStrategies: parseOperatorStrategies(json.operatorStrategies) }),
    failureClasses: stringList('failureClasses'),
    clientDialects: stringList('clientDialects'),
    ...(policy === undefined ? {} : { customModelPolicy: {
      allowPrivateNetworkOrigins: policy.allowPrivateNetworkOrigins as boolean,
      credentialSources: (policy.credentialSources as unknown[])
        .filter((source): source is 'environment' | 'custody' => source === 'environment' || source === 'custody'),
      credentialPrefix: policy.credentialPrefix as string,
      protocols: policy.protocols as CustomModelProtocol[],
      messagesApiVersion: policy.messagesApiVersion as string,
    } }),
  };
}

export type CustomModelProtocol = 'openai.chat-completions' | 'openai.responses' | 'anthropic.messages';
export type ProviderHostedModelProtocol = CustomModelProtocol | 'google.generate-content' | 'bedrock.converse';

function isCustomModelProtocol(value: unknown): value is CustomModelProtocol {
  return value === 'openai.chat-completions' || value === 'openai.responses' || value === 'anthropic.messages';
}

function isProviderHostedModelProtocol(value: unknown): value is ProviderHostedModelProtocol {
  return isCustomModelProtocol(value) || value === 'google.generate-content' || value === 'bedrock.converse';
}

export interface CustomModelForm {
  readonly publicModelId: string;
  readonly baseUrl: string;
  readonly upstreamModelId: string;
  readonly protocol: string;
  readonly messages?: { readonly apiVersion: string; readonly maxOutputTokens: string };
  /** Fixed headers as typed: one `Name: value` per line. */
  readonly headers?: string;
  readonly sessionHeader?: string;
  readonly credentialSource: '' | 'environment' | 'custody' | 'provider' | 'pool';
  readonly credentialName: string;
  readonly price?: CustomModelDeclaredPrice;
  readonly listed: boolean;
}

/** Explicit free is different from an unknown endpoint price. */
export type CustomModelDeclaredPrice = { readonly free: true } | CustomModelRates;

/** A custom model's rates in USD per million tokens; cache rates are optional. */
export interface CustomModelRates {
  readonly input: string;
  readonly output: string;
  /** A cache read; absent, charged at the input rate. */
  readonly cachedInput?: string;
  /** A cache write; absent, charged at the input rate. */
  readonly cacheWrite?: string;
  /** An hour-long cache write; absent, charged at the cache write rate. */
  readonly cacheWriteLong?: string;
}

/** The optional cache rates a price may carry beside input and output. */
export const CACHE_RATES = ['cachedInput', 'cacheWrite', 'cacheWriteLong'] as const;

/** The rates a form sends: input and output required, each cache rate only when one was entered. */
function ratesBody(price: CustomModelRates): CustomModelRates {
  const cache = CACHE_RATES.flatMap((rate) => {
    const value = price[rate]?.trim() ?? '';
    return value === '' ? [] : [[rate, value] as const];
  });
  return {
    input: required(price.input, 'input USD per million tokens'), output: required(price.output, 'output USD per million tokens'),
    ...Object.fromEntries(cache),
  };
}

export function compiledCustomModelsRequest(): RequestSpec {
  return get('/control/compiled/custom-models');
}

/** A catalogue provider as a choice for a model added from it; metadata only, no credential names or values. */
export interface CustomModelProviderChoice {
  readonly providerId: string;
  readonly label: string;
  /** The APIs a model added from this provider can use; empty when it can use none. */
  readonly protocols: ReadonlyArray<ProviderHostedModelProtocol>;
  readonly defaultProtocol?: ProviderHostedModelProtocol;
  readonly workspaceDependent: boolean;
  /** Why no model can be added from this provider now. */
  readonly unavailableReason?: string;
}

export function providerModelProtocol(choice: CustomModelProviderChoice | undefined, selected: ProviderHostedModelProtocol | ''): ProviderHostedModelProtocol | '' {
  if (choice?.protocols.length === 1) return choice.protocols[0]!;
  return selected || choice?.defaultProtocol || '';
}

export function customModelProvidersRequest(workspaceId?: string): RequestSpec {
  return get(`/control/compiled/custom-model-providers${workspaceId === undefined ? '' : `?workspaceId=${encodeURIComponent(workspaceId)}`}`);
}

export function parseCustomModelProviders(value: unknown): readonly CustomModelProviderChoice[] {
  if (!isObject(value) || !Array.isArray(value.providers)) throw new ClientError('unexpected custom model provider choices');
  return value.providers.map((choice) => {
    if (!isObject(choice) || typeof choice.providerId !== 'string' || typeof choice.label !== 'string'
      || !Array.isArray(choice.protocols) || !choice.protocols.every(isProviderHostedModelProtocol) || typeof choice.workspaceDependent !== 'boolean'
      || (choice.defaultProtocol !== undefined && (!isProviderHostedModelProtocol(choice.defaultProtocol) || !choice.protocols.includes(choice.defaultProtocol)))
      || (choice.unavailableReason !== undefined && typeof choice.unavailableReason !== 'string')) {
      throw new ClientError('unexpected custom model provider choice');
    }
    return { providerId: choice.providerId, label: choice.label, protocols: choice.protocols, workspaceDependent: choice.workspaceDependent,
      ...(choice.defaultProtocol === undefined ? {} : { defaultProtocol: choice.defaultProtocol }),
      ...(choice.unavailableReason === undefined ? {} : { unavailableReason: choice.unavailableReason }) };
  });
}

export interface CustomModelPoolChoice {
  readonly id: string;
  /** The scheme, host and port. The gateway checks the full base URL. */
  readonly baseUrl: string;
  readonly protocol: CustomModelProtocol;
  readonly available: boolean;
  readonly unavailableReason?: string;
}

export function customModelPoolsRequest(): RequestSpec {
  return get('/control/compiled/custom-model-pools');
}

export function parseCustomModelPools(value: unknown): readonly CustomModelPoolChoice[] {
  if (!isObject(value) || !Array.isArray(value.pools)) throw new ClientError('unexpected custom model pools');
  return value.pools.map((pool) => {
    if (!isObject(pool) || typeof pool.id !== 'string' || typeof pool.baseUrl !== 'string' || !isCustomModelProtocol(pool.protocol)
      || typeof pool.available !== 'boolean' || (pool.unavailableReason !== undefined && typeof pool.unavailableReason !== 'string')) {
      throw new ClientError('unexpected custom model pool');
    }
    return { id: pool.id, baseUrl: pool.baseUrl, protocol: pool.protocol, available: pool.available,
      ...(pool.unavailableReason === undefined ? {} : { unavailableReason: pool.unavailableReason }) };
  });
}

/** Serving status comes from the data plane, which the master key may read. */
export function customModelStatusRequest(): RequestSpec {
  return get('/v1/compiled/custom-models');
}

/** One `Name: value` per line; the gateway judges the names and values. */
function customModelHeaders(text: string): Record<string, string> {
  const headers = new Map<string, string>();
  for (const line of text.split('\n').map((entry) => entry.trim()).filter((entry) => entry !== '')) {
    const colon = line.indexOf(':');
    const name = line.slice(0, Math.max(colon, 0)).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === '' || value === '') throw new ClientError('write each header as Name: value, one per line');
    if (headers.has(name)) throw new ClientError(`the header ${name} is listed twice`);
    headers.set(name, value);
  }
  return Object.fromEntries(headers);
}

function serverModelDeclaration(form: CustomModelForm, credentialPrefix: string): Record<string, unknown> {
  const name = form.credentialName.trim();
  if ((form.credentialSource === 'environment' || form.credentialSource === 'custody') && !name.startsWith(credentialPrefix)) {
    throw new ClientError(`a custom model's credential name must start with ${credentialPrefix}`);
  }
  if (!isCustomModelProtocol(form.protocol)) throw new ClientError('choose the endpoint native protocol');
  let messages: { apiVersion: string; maxOutputTokens: number } | undefined;
  if (form.protocol === 'anthropic.messages') {
    const maximum = form.messages?.maxOutputTokens.trim();
    const maxOutputTokens = maximum === undefined || maximum === '' ? NaN : Number(maximum);
    if (form.messages === undefined || !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 1_000_000) {
      throw new ClientError('Messages requires an explicit maximum output token count from 1 to 1000000');
    }
    messages = { apiVersion: required(form.messages.apiVersion, 'installed Messages API version'), maxOutputTokens };
  } else if (form.messages !== undefined) throw new ClientError('Messages profile requires the Messages protocol');
  const headers = customModelHeaders(form.headers ?? '');
  const sessionHeader = form.sessionHeader?.trim() ?? '';
  return {
    publicModelId: required(form.publicModelId, 'public model id'),
    baseUrl: required(form.baseUrl, 'base URL'),
    upstreamModelId: required(form.upstreamModelId, 'upstream model id'),
    protocol: form.protocol,
    ...(messages === undefined ? {} : { messages }),
    ...(Object.keys(headers).length === 0 ? {} : { headers }),
    ...(sessionHeader === '' ? {} : { sessionHeader }),
    ...(form.price === undefined ? {} : { price: 'free' in form.price ? { free: true } : ratesBody(form.price) }),
    ...(form.credentialSource === '' ? {} : { credential: { [form.credentialSource]: required(name,
      form.credentialSource === 'provider' ? 'provider' : form.credentialSource === 'pool' ? 'pool ID' : 'credential name') } }),
    listed: form.listed,
  };
}

function addCustomModelDeclaration(declaration: Record<string, unknown>): RequestSpec {
  if (declaration.price === undefined) throw new ClientError('choose input and output rates or mark the model free');
  return { url: '/control/compiled/custom-models', method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(declaration) };
}

/** `credentialPrefix` is the name rule the gateway publishes. */
export function addCustomModelRequest(form: CustomModelForm, credentialPrefix: string): RequestSpec {
  return addCustomModelDeclaration(serverModelDeclaration(form, credentialPrefix));
}

/** Inputs beyond text a model added from a provider may accept. */
export type CustomModelInput = 'image' | 'file';

/** A model added from a catalogue provider, as its form holds it. Its address and key are the provider's. */
export interface ProviderModelForm {
  readonly publicModelId: string;
  readonly provider: string;
  readonly upstreamModelId: string;
  /** The API it is served on; empty lets the gateway choose the default. */
  readonly protocol: string;
  readonly inputs: ReadonlyArray<CustomModelInput>;
  readonly price?: CustomModelDeclaredPrice;
  readonly listed?: boolean;
}

function providerModelDeclaration(form: ProviderModelForm): Record<string, unknown> {
  if (form.protocol !== '' && !isProviderHostedModelProtocol(form.protocol)) throw new ClientError('choose the API');
  return {
    publicModelId: required(form.publicModelId, 'gateway model ID'),
    provider: required(form.provider, 'provider'),
    upstreamModelId: required(form.upstreamModelId, 'provider model ID'),
    ...(form.protocol === '' ? {} : { protocol: form.protocol }),
    ...(form.inputs.length === 0 ? {} : { inputs: [...form.inputs] }),
    ...(form.price === undefined ? {} : { price: 'free' in form.price ? { free: true } : ratesBody(form.price) }),
    ...(form.listed === undefined ? {} : { listed: form.listed }),
  };
}

/** Add a model from a catalogue provider with a declared price. It serves once saved. */
export function addProviderModelRequest(form: ProviderModelForm): RequestSpec {
  return addCustomModelDeclaration(providerModelDeclaration(form));
}

/** Replace a model added from a provider; it keeps serving, as it needs no test. */
export function replaceProviderModelRequest(form: ProviderModelForm, existing: Pick<CustomModelRow, 'revision' | 'protocol' | 'messages' | 'price'>): RequestSpec {
  if (existing.price !== undefined && form.price === undefined) throw new ClientError('choose input and output rates or mark the model free');
  const maxOutputTokens = existing.protocol === 'anthropic.messages' && (form.protocol === existing.protocol || form.protocol === '') ? existing.messages?.maxOutputTokens : undefined;
  return { url: `/control/compiled/custom-models/${encodeURIComponent(required(form.publicModelId, 'gateway model ID'))}${customModelMemberSearch(form.provider)}`, method: 'PUT', headers: JSON_HEADERS,
    body: JSON.stringify({ revision: required(existing.revision ?? '', 'declaration revision'), declaration: {
      ...providerModelDeclaration(form), ...(maxOutputTokens === undefined ? {} : { messages: { maxOutputTokens } }),
    } }) };
}

/** A complete edit always returns to pending and needs fresh qualification. */
export function replaceCustomModelRequest(form: CustomModelForm, credentialPrefix: string, revision: string): RequestSpec {
  const declaration = serverModelDeclaration(form, credentialPrefix);
  return { url: `/control/compiled/custom-models/${encodeURIComponent(required(form.publicModelId, 'public model id'))}`, method: 'PUT', headers: JSON_HEADERS,
    body: JSON.stringify({ revision: required(revision, 'declaration revision'), declaration }) };
}

function customModelMemberSearch(provider?: string, revision?: string): string {
  const params = new URLSearchParams();
  if (provider !== undefined) params.set('provider', required(provider, 'provider'));
  if (revision !== undefined) params.set('revision', required(revision, 'declaration revision'));
  return params.size === 0 ? '' : `?${params.toString()}`;
}

export function deleteCustomModelRequest(publicModelId: string, provider?: string, revision?: string): RequestSpec {
  return {
    url: `/control/compiled/custom-models/${encodeURIComponent(required(publicModelId, 'public model id'))}${customModelMemberSearch(provider, revision)}`,
    method: 'DELETE',
    headers: {},
  };
}

export function setCustomModelListedRequest(publicModelId: string, listed: boolean, expectedListed: boolean): RequestSpec {
  return { url: `/control/compiled/custom-models/${encodeURIComponent(required(publicModelId, 'public model id'))}`, method: 'PATCH', headers: JSON_HEADERS,
    body: JSON.stringify({ listed, expectedListed }) };
}

/** Each run is explicitly approved; neither a cap nor consent has a default. */
export function qualifyCustomModelRequest(publicModelId: string, input: { readonly provider?: string; readonly revision: string; readonly previousRunId?: string; readonly workspaceId: string; readonly capUsd: string; readonly consent: boolean }): RequestSpec {
  const capUsd = input.capUsd;
  const decimal = /^(0|[1-9]\d{0,8})(?:\.(\d{1,9}))?$/.exec(capUsd);
  const nanoUsd = decimal === null ? 0n : BigInt(decimal[1]!) * 1_000_000_000n + BigInt((decimal[2] ?? '').padEnd(9, '0'));
  if (nanoUsd <= 0n || nanoUsd > 100_000_000n) throw new ClientError('enter a positive canonical USD decimal with at most 9 decimal places, no greater than USD 0.10');
  if (input.consent !== true) throw new ClientError('approve the four-call qualification spend explicitly');
  return { url: `/control/compiled/custom-models/${encodeURIComponent(required(publicModelId, 'public model id'))}/qualification${customModelMemberSearch(input.provider)}`, method: 'POST', headers: JSON_HEADERS,
    body: JSON.stringify({ revision: required(input.revision, 'declaration revision'), ...(input.previousRunId === undefined ? {} : { previousRunId: input.previousRunId }), workspaceId: required(input.workspaceId, 'workspace'), capUsd, consent: true }) };
}

export function cancelCustomModelQualificationRequest(publicModelId: string, runId: string, provider?: string): RequestSpec {
  return { url: `/control/compiled/custom-models/${encodeURIComponent(required(publicModelId, 'public model id'))}/qualification/cancel${customModelMemberSearch(provider)}`, method: 'POST', headers: JSON_HEADERS,
    body: JSON.stringify({ runId: required(runId, 'qualification run ID') }) };
}

/** Revision-bound removal works even for a malformed stored entry with no usable model ID. */
export function deleteCustomModelEntryRequest(index: number, revision: string): RequestSpec {
  if (!Number.isSafeInteger(index) || index < 0) throw new ClientError('invalid custom model entry index');
  return { url: `/control/compiled/custom-model-entries/${index}`, method: 'DELETE', headers: JSON_HEADERS,
    body: JSON.stringify({ revision: required(revision, 'entry revision') }) };
}

export type CustomModelStatus = 'served' | 'disabled' | 'failed' | 'unknown' | 'pending' | 'testing' | 'requalification';
export const qualificationFailures = ['missing_credential', 'upstream_auth', 'upstream_not_found', 'upstream_rate_limited', 'upstream_error', 'timeout', 'protocol_mismatch', 'cap_exceeded', 'cancelled', 'stale', 'incompatible', 'interrupted'] as const;
export const qualificationChecks = ['history', 'streaming', 'function_call', 'function_result'] as const;

export interface CustomModelRow {
  readonly implicitProtocol?: boolean;
  readonly publicModelId: string;
  /** The catalogue provider it was added from; absent for a model on your own server. */
  readonly provider?: string;
  /** Inputs beyond text a model from a provider accepts. */
  readonly inputs?: ReadonlyArray<CustomModelInput>;
  /** A server model that reads a provider's key: that provider's exact API address, which an edit re-enters. */
  readonly providerApiOrigin?: string;
  /** Scheme, host and port only: the base URL's path never enters dashboard state. */
  readonly origin: string;
  readonly upstreamModelId: string;
  readonly protocol?: ProviderHostedModelProtocol;
  readonly messages?: { readonly apiVersion: string; readonly maxOutputTokens: number };
  /** Fixed headers and the session header a model on your own server is sent, which an edit re-enters. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly sessionHeader?: string;
  readonly revision?: string;
  readonly price?: CustomModelDeclaredPrice;
  readonly qualificationEstimateUsd?: string;
  readonly qualificationUnavailableReason?: string;
  readonly qualification?: { readonly status: 'pending' | 'testing' | 'failed' | 'enabled'; readonly runId?: string; readonly failure?: (typeof qualificationFailures)[number]; readonly failedCheck?: (typeof qualificationChecks)[number] };
  readonly entryIndex?: number;
  readonly entryRevision?: string;
  /** The credential's name and store; its value never reaches the dashboard. */
  readonly credential?: { readonly source: 'environment' | 'custody' | 'provider' | 'pool'; readonly name: string };
  readonly listed: boolean;
  readonly status: CustomModelStatus;
  readonly reason?: string;
  /** The catalogue serves this id: the gateway routes it to the catalogue model and turned this one off. */
  readonly shadowed?: true;
}

/** Joins the admin declarations with the data plane's serving status. */
export function parseCustomModels(declarations: unknown, status: unknown): ReadonlyArray<CustomModelRow> {
  const shape = 'unexpected /control/compiled/custom-models response shape';
  if (!isObject(declarations) || !Array.isArray(declarations.customModels)) throw new ClientError(shape);
  const reported = new Map<string, { status: string; problem?: { code?: unknown; message?: unknown } }>();
  const modelsWithSiblings = new Set<string>();
  const seen = new Set<string>();
  for (const value of declarations.customModels) {
    if (!isObject(value) || typeof value.publicModelId !== 'string') continue;
    if (seen.has(value.publicModelId)) modelsWithSiblings.add(value.publicModelId);
    seen.add(value.publicModelId);
  }
  const memberKey = (model: string, provider: unknown) => `${model}\0${typeof provider === 'string' ? provider : ''}`;
  if (isObject(status) && Array.isArray(status.customModels)) {
    for (const entry of status.customModels) {
      if (isObject(entry) && typeof entry.publicModelId === 'string' && typeof entry.status === 'string') {
        reported.set(memberKey(entry.publicModelId, entry.provider), {
          status: entry.status,
          ...(isObject(entry.problem) ? { problem: entry.problem } : {}),
        });
      }
    }
  }
  return declarations.customModels.map((value): CustomModelRow => {
    if (!isObject(value) || typeof value.publicModelId !== 'string') throw new ClientError(shape);
    const entry = typeof value.entryIndex === 'number' && Number.isSafeInteger(value.entryIndex) && value.entryIndex >= 0 && typeof value.entryRevision === 'string'
      ? { entryIndex: value.entryIndex, entryRevision: value.entryRevision } : {};
    if (isObject(value.problem) && value.problem.code === 'invalid_declaration') {
      // Only this server-projected shape diagnostic is safe; an arbitrary problem.message is not.
      const detail = typeof value.problem.declarationReason === 'string' ? `: ${value.problem.declarationReason}` : '';
      return { publicModelId: value.publicModelId, origin: 'Invalid declaration', upstreamModelId: '', listed: false,
        status: 'disabled', reason: `Stored declaration is invalid${detail}; remove it, then declare it again with a protocol.`, ...entry };
    }
    if (typeof value.baseUrl !== 'string' || typeof value.upstreamModelId !== 'string' || !isProviderHostedModelProtocol(value.protocol)
      || (typeof value.provider !== 'string' && !isCustomModelProtocol(value.protocol))) throw new ClientError(shape);
    const credential = isObject(value.credential)
      ? typeof value.credential.environment === 'string'
        ? { source: 'environment' as const, name: value.credential.environment }
        : typeof value.credential.custody === 'string'
          ? { source: 'custody' as const, name: value.credential.custody }
          : typeof value.credential.provider === 'string' ? { source: 'provider' as const, name: value.credential.provider }
            : typeof value.credential.pool === 'string' ? { source: 'pool' as const, name: value.credential.pool } : undefined
      : undefined;
    let origin: string;
    try {
      origin = new URL(value.baseUrl).origin;
    } catch {
      origin = 'invalid URL';
    }
    const report = reported.get(memberKey(value.publicModelId, value.provider))
      ?? (modelsWithSiblings.has(value.publicModelId) ? undefined : reported.get(memberKey(value.publicModelId, undefined)));
    const qualification = isObject(value.qualification) && ['pending', 'testing', 'failed', 'enabled'].includes(String(value.qualification.status))
      ? { status: value.qualification.status as 'pending' | 'testing' | 'failed' | 'enabled',
        ...(qualificationFailures.includes(value.qualification.failure as (typeof qualificationFailures)[number]) ? { failure: value.qualification.failure as (typeof qualificationFailures)[number] } : {}),
        ...(qualificationChecks.includes(value.qualification.failedCheck as (typeof qualificationChecks)[number]) ? { failedCheck: value.qualification.failedCheck as (typeof qualificationChecks)[number] } : {}),
        ...(typeof value.qualification.runId === 'string' ? { runId: value.qualification.runId } : {}) } : undefined;
    const declared = isObject(value.price) ? value.price : undefined;
    const price: CustomModelDeclaredPrice | undefined = declared === undefined ? undefined
      : declared.free === true ? { free: true } : typeof declared.input === 'string' && typeof declared.output === 'string'
        ? { input: declared.input, output: declared.output,
          ...Object.fromEntries(CACHE_RATES.flatMap((rate) => (typeof declared[rate] === 'string' ? [[rate, declared[rate]]] : []))) } : undefined;
    const status: CustomModelStatus = report?.problem?.code === 'stale_qualification' ? 'requalification'
      : qualification?.status === 'pending' ? 'pending' : qualification?.status === 'testing' ? 'testing' : qualification?.status === 'failed' ? 'failed' : report === undefined
      ? 'unknown'
      : report.status === 'serving'
        ? 'served'
        : report.problem?.code === 'operator_compile_failed' ? 'failed' : 'disabled';
    const inputs = Array.isArray(value.inputs) ? value.inputs.filter((input): input is CustomModelInput => input === 'image' || input === 'file') : [];
    return {
      publicModelId: value.publicModelId,
      ...(typeof value.provider === 'string' ? { provider: value.provider } : {}),
      ...(inputs.length === 0 ? {} : { inputs }),
      ...(typeof value.providerApiOrigin === 'string' ? { providerApiOrigin: value.providerApiOrigin } : {}),
      origin,
      upstreamModelId: value.upstreamModelId,
      protocol: value.protocol,
      ...(value.implicitProtocol === true ? { implicitProtocol: true } : {}),
      ...(value.protocol === 'anthropic.messages' && isObject(value.messages) && typeof value.messages.apiVersion === 'string'
        && typeof value.messages.maxOutputTokens === 'number' && Number.isSafeInteger(value.messages.maxOutputTokens) && value.messages.maxOutputTokens > 0
        ? { messages: { apiVersion: value.messages.apiVersion, maxOutputTokens: value.messages.maxOutputTokens } } : {}),
      ...(isObject(value.headers) ? { headers: Object.fromEntries(Object.entries(value.headers).filter((header): header is [string, string] => typeof header[1] === 'string')) } : {}),
      ...(typeof value.sessionHeader === 'string' ? { sessionHeader: value.sessionHeader } : {}),
      ...(typeof value.revision === 'string' ? { revision: value.revision } : {}),
      ...(price === undefined ? {} : { price }),
      ...(typeof value.qualificationEstimateUsd === 'string' ? { qualificationEstimateUsd: value.qualificationEstimateUsd } : {}),
      ...(typeof declarations.qualificationUnavailableReason === 'string' ? { qualificationUnavailableReason: declarations.qualificationUnavailableReason } : {}),
      ...(qualification === undefined ? {} : { qualification }),
      ...entry,
      ...(credential === undefined ? {} : { credential }),
      listed: value.listed !== false,
      status,
      ...(typeof report?.problem?.message === 'string' ? { reason: report.problem.message } : {}),
      ...(report?.problem?.code === 'reviewed_address_collision' ? { shadowed: true as const } : {}),
    };
  });
}

/**
 * A listing row: IDENTITY AND POLICY, never a bearer.
 *
 * There is no `key`. The previous shape had one, and the listing really did
 * return every stored credential — that was one of the two registry exposures
 * the credential work closed. A client that still expects `key` is asking the server
 * to hand back key material; the fix is here, not on the server.
 */
export interface VirtualKeyView {
  /** Public id for a v2 entry; a keyed fingerprint for a legacy one. */
  readonly keyId: string;
  /** Display form. Never derived from a live secret. */
  readonly preview: string;
  /**
   * A tombstone that must be reissued: an entry that authenticates nothing
   * any more, kept so its client can be told to ask for a new key.
   */
  readonly legacy: boolean;
  // The models this key may call. Empty means unrestricted ("all models").
  readonly allowedModels: ReadonlyArray<string>;
}

// Narrows the GET /control/virtual-keys payload — `[{ keyId, preview, legacy,
// allowedModels? }]` — into views for the vk list panel. A missing
// `allowedModels` means the key is unrestricted (rendered as "all models");
// when present it must be a string[], and any non-string entries are dropped
// rather than failing the whole list.
export function parseVirtualKeys(json: unknown): ReadonlyArray<VirtualKeyView> {
  if (!Array.isArray(json)) throw new ClientError('unexpected /control/virtual-keys response shape');
  return json.map((entry) => parseVirtualKey(entry));
}

function parseVirtualKey(value: unknown): VirtualKeyView {
  if (
    !isObject(value) ||
    typeof value.keyId !== 'string' ||
    typeof value.preview !== 'string' ||
    typeof value.legacy !== 'boolean'
  ) {
    throw new ClientError('unexpected /control/virtual-keys entry shape');
  }
  const allowedModels = Array.isArray(value.allowedModels)
    ? value.allowedModels.filter((m): m is string => typeof m === 'string')
    : [];
  return { keyId: value.keyId, preview: value.preview, legacy: value.legacy, allowedModels };
}

/**
 * The 201 body from a mint: the token, exactly once.
 *
 * SHOW-ONCE IS A PROPERTY OF THE SERVER, NOT OF THIS CLIENT. There is no route
 * that can produce this token again — the store holds only a keyed verifier —
 * so a caller that discards it has to revoke and re-mint. Nothing here may
 * cache it, and the response is sent `Cache-Control: no-store` for the same
 * reason.
 */
export interface MintedVirtualKey {
  readonly keyId: string;
  /** The bearer. Display once, then drop it. */
  readonly token: string;
  /** The server's own warning text, rendered rather than re-worded. */
  readonly shownOnce: string;
  readonly allowedModels: ReadonlyArray<string>;
}

export function parseMintedVirtualKey(json: unknown): MintedVirtualKey {
  if (
    !isObject(json) ||
    typeof json.keyId !== 'string' ||
    typeof json.token !== 'string' ||
    typeof json.shownOnce !== 'string'
  ) {
    throw new ClientError('unexpected /control/virtual-keys create response shape');
  }
  const allowedModels = Array.isArray(json.allowedModels)
    ? json.allowedModels.filter((m): m is string => typeof m === 'string')
    : [];
  return { keyId: json.keyId, token: json.token, shownOnce: json.shownOnce, allowedModels };
}

// Pretty-prints a string IFF it parses to a JSON object/array (the structured
// example returns its result as a JSON STRING in the content field). Bare JSON
// scalars (`"42"`, `"true"`) are left as text so plain numeric/boolean answers
// aren't reformatted; non-JSON text falls straight through.
function maybePrettyJson(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === 'object') {
      return JSON.stringify(parsed, null, 2);
    }
  } catch {
    // not JSON — return as-is below
  }
  return text;
}

// Renders an OpenAI `tool_calls` array (function name + pretty-printed JSON
// arguments) for display. The gateway proxies tool DEFINITIONS and never
// executes them, so a tool-calling turn comes back as `content: null` plus
// these calls — this is what the panel (and the conversation thread) shows for a
// tool-calling assistant turn. Exported so the thread UI renders a stored
// tool_calls turn identically to the Response pane.
/** Arguments in a fence, so the Markdown view shows them as code. A longer fence holds one the arguments contain. */
function fencedJson(text: string): string {
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/gu)].map(([run]) => run.length + 1)));
  return `${fence}json\n${text}\n${fence}`;
}

export function formatToolCalls(toolCalls: ReadonlyArray<unknown>): string {
  const blocks: string[] = [];
  for (const tc of toolCalls) {
    if (!isObject(tc)) continue;
    const fn = isObject(tc.function) ? tc.function : undefined;
    const name = fn !== undefined && typeof fn.name === 'string' ? fn.name : '(unknown)';
    const rawArgs = fn !== undefined && typeof fn.arguments === 'string' ? fn.arguments : '';
    blocks.push('tool_call: ' + name + '\n' + fencedJson(maybePrettyJson(rawArgs)));
  }
  return blocks.join('\n\n');
}

// Narrows a chat-completions response's `tool_calls` into the strict `ToolCall`
// shape the thread stores + the loop UI renders. Missing name/arguments degrade
// to '' (rather than dropping the call); a missing/blank id is synthesized from
// the index so the tool-result turn always has a stable `tool_call_id` to answer.
// Returns [] for a plain (non-tool) response.
export function extractToolCalls(json: unknown): ReadonlyArray<ToolCall> {
  if (isObject(json) && Array.isArray(json.choices)) {
    const first = json.choices[0];
    if (isObject(first) && isObject(first.message) && Array.isArray(first.message.tool_calls)) {
      return normalizeToolCalls(first.message.tool_calls);
    }
  }
  return [];
}

function normalizeToolCalls(raw: ReadonlyArray<unknown>): ReadonlyArray<ToolCall> {
  const calls: ToolCall[] = [];
  for (let i = 0; i < raw.length; i++) {
    const tc = raw[i];
    if (!isObject(tc)) continue;
    const fn = isObject(tc.function) ? tc.function : undefined;
    const name = fn !== undefined && typeof fn.name === 'string' ? fn.name : '';
    const args = fn !== undefined && typeof fn.arguments === 'string' ? fn.arguments : '';
    const id = typeof tc.id === 'string' && tc.id !== '' ? tc.id : 'call_' + String(i);
    // Preserve any opaque provider extension (e.g. Gemini's
    // `extra_content.google.thought_signature`) so the tool-loop follow-up
    // round-trips it verbatim; without this the narrowing would drop it and the
    // replayed Gemini request would 400.
    calls.push({
      id,
      type: 'function',
      function: { name, arguments: args },
      ...(tc.extra_content !== undefined ? { extra_content: tc.extra_content } : {}),
    });
  }
  return calls;
}

// Builds a tool-result TURN to append after an assistant tool_calls turn:
// `{ role:'tool', tool_call_id, content }`. `content` is the (user-supplied,
// stub-prefilled) result string for the call identified by `toolCallId`. This is
// what closes one round of the tool loop; the follow-up `conversationRequest`
// then carries the assistant tool_calls turn + these results as a valid thread.
export function toolResultTurn(toolCallId: string, content: string): ChatMessage {
  return { role: 'tool', tool_call_id: toolCallId, content };
}

// Deterministic canned result for AUTO-RUN mode: the playground answers the
// `get_weather` demo tool call itself (no human in the loop) with plausible,
// clearly-fake weather JSON that ECHOES the requested location so the result
// reads naturally in the trace. The location is echoed from the call's parsed
// arguments; a `source:"demo stub"` marker keeps it honest. Falls back to an
// "unknown" location when the arguments are absent or not JSON. Pure +
// deterministic so the auto-loop is reproducible and testable.
export function autoToolResultContent(toolCall: ToolCall): string {
  const rawArgs = toolCall.function.arguments;
  let location: unknown = 'unknown';
  try {
    const parsed: unknown = JSON.parse(rawArgs);
    if (parsed !== null && typeof parsed === 'object' && 'location' in parsed) {
      const loc = (parsed as Record<string, unknown>)['location'];
      if (loc !== undefined) location = loc;
    }
  } catch {
    // non-JSON arguments — fall back to the placeholder location
  }
  return JSON.stringify({ location, temp_c: 22, condition: 'sunny', source: 'demo stub' });
}

// Extracts the displayable assistant output from a chat-completions response.
// Branches: a pure tool-call turn (`content: null` + `tool_calls`) → rendered
// calls; JSON-string content (structured output) → pretty-printed; plain text
// → as-is. tool_calls is checked first because such turns carry null content.
export function parseTestCallText(json: unknown): string {
  if (isObject(json) && Array.isArray(json.choices)) {
    const first = json.choices[0];
    if (isObject(first) && isObject(first.message)) {
      const message = first.message;
      if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
        return formatToolCalls(message.tool_calls);
      }
      if (typeof message.content === 'string') {
        return maybePrettyJson(message.content);
      }
    }
  }
  throw new ClientError('response did not contain an assistant message');
}

// Builds the assistant TURN to append to the running conversation thread. A
// tool-calling turn is stored STRUCTURALLY — `{ role:'assistant', content:'',
// tool_calls }` — so the follow-up request round-trips a valid `tool_calls`
// array (the thread renders it from `tool_calls`, and the loop UI answers each
// call). A plain/structured turn stores `{ role:'assistant', content }` with the
// same display text `parseTestCallText` produces. Throws the same typed error
// when the response carries no assistant message.
export function extractAssistantMessage(json: unknown): ChatMessage {
  const toolCalls = extractToolCalls(json);
  if (toolCalls.length > 0) {
    return { role: 'assistant', content: '', tool_calls: toolCalls };
  }
  return { role: 'assistant', content: parseTestCallText(json) };
}

// Renders Responses `function_call` output items (name + pretty-printed JSON
// arguments) for display — the Responses-dialect mirror of `renderToolCalls`.
// The egress carries `arguments` as a JSON STRING (see egress/responses.ts
// functionCallItem), matching the chat side's display shape exactly.
function renderResponsesFunctionCalls(items: ReadonlyArray<unknown>): string {
  const blocks: string[] = [];
  for (const item of items) {
    if (!isObject(item)) continue;
    const name = typeof item.name === 'string' ? item.name : '(unknown)';
    const rawArgs = typeof item.arguments === 'string' ? item.arguments : '';
    blocks.push('tool_call: ' + name + '\n' + fencedJson(maybePrettyJson(rawArgs)));
  }
  return blocks.join('\n\n');
}

// Extracts the displayable assistant output from a Responses-API response. The
// egress shape is `{ output: [ … ] }` (see egress/responses.ts), where each item
// is a `reasoning`, `message`, or `function_call`. Tool-calling turns carry
// `function_call` items (and no message), so those are rendered FIRST — mirroring
// the chat side, which checks `tool_calls` before `content`. Otherwise we scan
// for the first `message` item's `output_text` block; structured output arrives
// as a JSON string there, so it is pretty-printed for parity with chat.
export function parseResponsesText(json: unknown): string {
  if (isObject(json) && Array.isArray(json.output)) {
    const functionCalls = json.output.filter((item) => isObject(item) && item.type === 'function_call');
    const parts: string[] = [];
    for (const item of json.output) {
      if (isObject(item) && item.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (isObject(part) && part.type === 'output_text' && typeof part.text === 'string') {
            parts.push(part.text);
          }
        }
      }
    }
    const text = parts.join('');
    return [text ? maybePrettyJson(text) : '', renderResponsesFunctionCalls(functionCalls)]
      .filter(Boolean).join('\n\n') || 'No text or tool calls returned.';
  }
  throw new ClientError('response did not contain an assistant message');
}

// The display adapter uses call_id, never the output item's id. Native output
// items themselves stay opaque in the Responses input history for replay.
export function extractResponsesToolCalls(output: readonly unknown[]): readonly ToolCall[] {
  return output.flatMap((item) =>
    isObject(item) && item.type === 'function_call' && typeof item.call_id === 'string' && item.call_id !== ''
      ? [{ id: item.call_id, type: 'function' as const, function: {
          name: typeof item.name === 'string' ? item.name : '',
          arguments: typeof item.arguments === 'string' ? item.arguments : '',
        } }]
      : [],
  );
}

export interface StreamEventHistory {
  readonly events: readonly unknown[];
  readonly droppedEvents: number;
}

export function appendStreamEvent(state: StreamEventHistory, event: unknown): StreamEventHistory {
  const events = [...state.events, event];
  const dropped = Math.max(0, events.length - 200);
  return { events: events.slice(dropped), droppedEvents: state.droppedEvents + dropped };
}

export interface ResponsesStream extends StreamEventHistory {
  readonly output: readonly unknown[];
  /** Native indexes stay internal; replay output is always dense. */
  readonly indexedOutput?: Readonly<Record<number, unknown>>;
  readonly text: string;
  readonly error?: string;
}

// Incremental items are usable even when EOF arrives without response.completed.
// Done/completed snapshots replace, rather than append to, their partial item.
export function appendResponsesEvent(state: ResponsesStream, event: unknown): ResponsesStream {
  const history = appendStreamEvent(state, event);
  const items = { ...state.indexedOutput ?? Object.fromEntries(state.output.map((item, index) => [index, item])) };
  let text = state.text;
  if (isObject(event)) {
    if (event.type === 'response.failed' || event.type === 'error') {
      return { ...state, ...history, error: typeof event.message === 'string'
        ? event.message : describeError(isObject(event.error) ? event : event.response) };
    }
    const index = typeof event.output_index === 'number' && Number.isInteger(event.output_index) && event.output_index >= 0
      ? event.output_index
      : Number(Object.entries(items).find(([, item]) => isObject(item) && item.id === event.item_id)?.[0] ?? -1);
    if ((event.type === 'response.output_item.added' || event.type === 'response.output_item.done') && index >= 0 && isObject(event.item)) {
      items[index] = event.item;
    } else if ((event.type === 'response.function_call_arguments.delta' || event.type === 'response.function_call_arguments.done') && index >= 0 && isObject(items[index])) {
      const item = items[index];
      items[index] = {
        ...item,
        arguments: event.type === 'response.function_call_arguments.done'
          ? event.arguments
          : String(item.arguments ?? '') + String(event.delta ?? ''),
        ...(typeof event.name === 'string' ? { name: event.name } : {}),
      };
    } else if (index >= 0 && isObject(items[index]) && items[index].type === 'message') {
      const item = items[index];
      const content = Array.isArray(item.content) ? item.content.slice() : [];
      const partIndex = typeof event.content_index === 'number' && Number.isInteger(event.content_index) && event.content_index >= 0 ? event.content_index : 0;
      if (event.type === 'response.content_part.added' || event.type === 'response.content_part.done') {
        if (isObject(event.part)) content[partIndex] = event.part;
      } else if (event.type === 'response.output_text.delta' || event.type === 'response.output_text.done') {
        const part: Record<string, unknown> = isObject(content[partIndex]) ? content[partIndex] : { type: 'output_text', text: '' };
        content[partIndex] = { ...part, text: event.type === 'response.output_text.done' ? event.text : String(part.text ?? '') + String(event.delta ?? '') };
      }
      items[index] = { ...item, content };
    }
    text += extractStreamTextDelta(event);
    if ((event.type === 'response.completed' || event.type === 'response.incomplete') && isObject(event.response) && Array.isArray(event.response.output)) {
      return { ...history, output: event.response.output, text };
    }
  }
  const output = Object.values(items).map((item) => isObject(item) && Array.isArray(item.content)
    ? { ...item, content: item.content.filter(() => true) } : item);
  return { ...history, output, indexedOutput: items, text };
}

// Extracts the displayable assistant output from an Anthropic Messages response.
// Text and tool_use blocks render; signed reasoning remains native replay data.
export function parseMessagesText(json: unknown): string {
  if (isObject(json) && Array.isArray(json.content)) {
    const parts: string[] = [];
    const calls: unknown[] = [];
    for (const block of json.content) {
      if (isObject(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      if (isObject(block) && block.type === 'tool_use' && block.input !== undefined)
        calls.push({ name: block.name, arguments: typeof block.input === 'string' ? block.input : JSON.stringify(block.input) });
    }
    if (parts.length || calls.length)
      return [maybePrettyJson(parts.join('')), renderResponsesFunctionCalls(calls)].filter(Boolean).join('\n\n');
    if (json.content.length && json.content.every((block: unknown) => isObject(block) && (
      (block.type === 'thinking' && (typeof block.thinking === 'string' || typeof block.signature === 'string')) ||
      (block.type === 'redacted_thinking' && typeof block.data === 'string')
    ))) return 'No text or tool calls returned.';
  }
  throw new ClientError('response did not contain an assistant message');
}

/** Content-block indexes identify partial tools independently of text blocks. */
export function appendMessagesEvent(content: Readonly<Record<number, unknown>>, event: unknown): Readonly<Record<number, unknown>> {
  if (!isObject(event) || typeof event.index !== 'number') return content;
  if (event.type === 'content_block_start' && isObject(event.content_block))
    return { ...content, [event.index]: event.content_block };
  const block = content[event.index];
  if (event.type === 'content_block_stop' && isObject(block) && block.type === 'tool_use' && typeof block.input === 'string') {
    try {
      return { ...content, [event.index]: { ...block, input: JSON.parse(block.input) as unknown } };
    } catch { throw new ClientError('Messages tool input was not valid JSON. Retry this turn.'); }
  }
  if (event.type !== 'content_block_delta' || !isObject(block) || !isObject(event.delta)) return content;
  if (event.delta.type === 'citations_delta' && block.type === 'text' && isObject(event.delta.citation))
    return { ...content, [event.index]: { ...block, citations: [...(Array.isArray(block.citations) ? block.citations : []), event.delta.citation] } };
  if (event.delta.type === 'text_delta')
    return { ...content, [event.index]: { ...block, text: String(block.text ?? '') + String(event.delta.text ?? '') } };
  if (event.delta.type === 'thinking_delta')
    return { ...content, [event.index]: { ...block, thinking: String(block.thinking ?? '') + String(event.delta.thinking ?? '') } };
  if (event.delta.type === 'signature_delta')
    return { ...content, [event.index]: { ...block, signature: String(block.signature ?? '') + String(event.delta.signature ?? '') } };
  if (event.delta.type === 'input_json_delta')
    return { ...content, [event.index]: { ...block, input: (typeof block.input === 'string' ? block.input : '') + String(event.delta.partial_json ?? '') } };
  return content;
}

/** Display/dispatch adapter only; original blocks are replayed unchanged. */
export function extractMessagesToolCalls(content: readonly unknown[]): readonly ToolCall[] {
  return content.flatMap((block) => isObject(block) && block.type === 'tool_use' && typeof block.id === 'string'
    ? [{ id: block.id, type: 'function' as const, function: {
        name: typeof block.name === 'string' ? block.name : '',
        arguments: typeof block.input === 'string' ? block.input : JSON.stringify(block.input ?? {}),
      } }] : []);
}

// --- streaming (SSE) parsing ------------------------------------------------
//
// The browser glue reads the streamed body, splits it into `\n\n`-delimited
// frames, and feeds each frame through these two PURE helpers — so the parsing
// rules are unit-tested without a ReadableStream. `parseSseFrame` turns one raw
// frame into its decoded JSON payload (or null); `extractStreamTextDelta` pulls
// the incremental text out of that payload for either endpoint's shape.

// Decodes a single SSE frame (a block of lines) into its `data:` JSON payload.
// Returns null for the `[DONE]` sentinel, comment/keep-alive frames, frames
// with no `data:` line, and unparseable data. The `event:` line (present on the
// Responses stream) is ignored — the payload's own `type` field is the
// discriminator the delta extractor reads.
export function parseSseFrame(frame: string): unknown {
  const dataLines: string[] = [];
  for (const line of frame.split('\n')) {
    // Per the SSE spec, a single leading space after the colon is stripped.
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  if (dataLines.length === 0) return null;
  const data = dataLines.join('\n');
  if (data === '[DONE]') return null;
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

// Extracts the incremental text delta from a parsed SSE payload, for every
// streaming shape:
//   • Responses: a `response.output_text.delta` event carries `.delta`.
//   • Chat: a `chat.completion.chunk` carries text at `choices[0].delta.content`.
//   • Anthropic Messages: a `content_block_delta` event carries a `text_delta`
//     block at `delta.text` (thinking/signature deltas carry no user text).
// Returns '' for anything else — the chat role chunk (`delta.role`, no content),
// the trailing usage chunk (`choices: []`, so `choices[0]` is undefined),
// Responses/Anthropic lifecycle events, and non-object inputs — so the caller
// can append blindly without per-frame branching.
export function extractStreamTextDelta(parsed: unknown): string {
  if (!isObject(parsed)) return '';
  if (parsed.type === 'response.output_text.delta' && typeof parsed.delta === 'string') {
    return parsed.delta;
  }
  if (parsed.type === 'content_block_delta' && isObject(parsed.delta) && parsed.delta.type === 'text_delta' && typeof parsed.delta.text === 'string') {
    return parsed.delta.text;
  }
  if (Array.isArray(parsed.choices)) {
    const first = parsed.choices[0];
    if (isObject(first) && isObject(first.delta) && typeof first.delta.content === 'string') {
      return first.delta.content;
    }
  }
  return '';
}

// Best-effort human message from an OpenAI-shaped error body.
export function describeError(json: unknown): string {
  if (isObject(json) && isObject(json.error) && typeof json.error.message === 'string') {
    return json.error.message;
  }
  return 'request failed';
}

// --- curl builder -----------------------------------------------------------

// Masks a bearer token for display: shows first 4 + … + last 4 chars.
function maskToken(token: string): string {
  if (token.length <= 8) return token;
  return token.slice(0, 4) + '…' + token.slice(-4);
}

// Escapes a string for use inside a single-quoted shell argument. In POSIX
// shell, the only character that cannot appear inside single quotes is a single
// quote itself. The standard escape is to end the current single-quoted segment,
// emit an escaped literal quote, and re-open the single-quoted segment:
//   can't  →  'can'\''t'
function shellEscape(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

// Builds a curl command string from a RequestSpec and bearer token. The token
// is masked in the returned string (first4…last4) so it's safe to display. The
// optional origin resolves a relative gateway URL for a copy-pasteable command,
// without copying credentials or a path from the supplied origin.
//
// With `tokenDisplay: 'env'` the token is a shell variable name such as
// `$TOKEDEX_API_KEY`, left for the shell to expand (double quotes), so the
// command is complete without showing anything derived from a secret.
export function buildCurlCommand(spec: RequestSpec, bearerToken: string, options: { readonly tokenDisplay?: 'mask' | 'env'; readonly origin?: string } = {}): string {
  const parts: string[] = ['curl'];
  parts.push('-X ' + spec.method);
  parts.push(shellEscape(options.origin ? new URL(spec.url, new URL(options.origin).origin).href : spec.url));

  // Emit the Authorization header with the masked token.
  parts.push(options.tokenDisplay === 'env'
    ? '-H "Authorization: Bearer ' + bearerToken.replace(/[^A-Za-z0-9_$]/g, '') + '"'
    : '-H ' + shellEscape('Authorization: Bearer ' + maskToken(bearerToken)));

  // Emit any other headers from the spec (e.g. Content-Type).
  for (const [name, value] of Object.entries(spec.headers)) {
    parts.push('-H ' + shellEscape(name + ': ' + value));
  }

  if (spec.body !== undefined) {
    parts.push('-d ' + shellEscape(spec.body));
  }

  return parts.join(' \\\n  ');
}

// --- observability (/observability/v1/*) request builders -------------------
//
// The versioned read API (DASH0 contract). Filters are AND-combined; the client
// computes `since`/`until` (there is no server range enum) and echoes the opaque
// `cursor` verbatim. Empty/undefined filter values are OMITTED from the query so
// the wire request only carries the filters actually in play.

// The filter set for GET /observability/v1/traces. All optional; `limit`
// defaults server-side. `cursor` is the opaque keyset token from `page.next`.
export interface TraceListFilters {
  readonly since?: string | undefined;
  readonly until?: string | undefined;
  readonly status?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly agent?: string | undefined;
  readonly project?: string | undefined;
  readonly tag?: string | undefined;
  readonly search?: string | undefined;
  /** TypeScript gateway: `grouped` lists sessions only. */
  readonly sessions?: 'grouped' | 'sourced' | undefined;
  /** TypeScript gateway with user management: the workspace the calls were made in. */
  readonly workspaceId?: string | undefined;
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
}

export function tracesRequest(filters?: TraceListFilters): RequestSpec {
  const f = filters ?? {};
  return get('/observability/v1/traces' + queryString({
    since: f.since,
    until: f.until,
    status: f.status,
    provider: f.provider,
    model: f.model,
    agent: f.agent,
    project: f.project,
    tag: f.tag,
    search: f.search,
    sessions: f.sessions,
    workspaceId: f.workspaceId,
    cursor: f.cursor,
    limit: f.limit !== undefined ? String(f.limit) : undefined,
  }));
}

export function traceDetailRequest(id: string): RequestSpec {
  return get('/observability/v1/traces/' + encodeURIComponent(required(id, 'id')));
}

// Filters for GET /observability/v1/usage. `groupBy` is required; the rest ride
// the shared list envelope (since/until/cursor/limit). `search` is the same
// broadened substring filter as /traces (matched server-side over span columns).
export interface UsageFilters {
  readonly since?: string;
  readonly until?: string;
  readonly search?: string | undefined;
  readonly cursor?: string;
  readonly limit?: number;
  // The attribution filters, honoured only with user management on (a
  // gateway without it, as the Python and Rust gateways are, ignores them).
  // Each narrows to the calls one key, one person or one workspace made; a
  // reader's own scope still applies, so a filter outside it reads as no calls.
  readonly keyId?: string | undefined;
  readonly userId?: string | undefined;
  readonly workspaceId?: string | undefined;
  /** `csv` asks the gateway for its server-side export (user management on). */
  readonly format?: ExportFormat | undefined;
}

export type ExportFormat = 'json' | 'csv';

export function usageRequest(groupBy: UsageGroupBy, filters?: UsageFilters): RequestSpec {
  const g = required(groupBy, 'groupBy');
  const f = filters ?? {};
  return get('/observability/v1/usage' + queryString({
    groupBy: g,
    since: f.since,
    until: f.until,
    search: f.search,
    cursor: f.cursor,
    limit: f.limit !== undefined ? String(f.limit) : undefined,
    keyId: f.keyId,
    userId: f.userId,
    workspaceId: f.workspaceId,
    format: f.format,
  }));
}

// The span filters the attributed reads share (user management on).
export interface AttributedFilters {
  readonly since?: string | undefined;
  readonly until?: string | undefined;
  readonly status?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly agent?: string | undefined;
  readonly project?: string | undefined;
  readonly tag?: string | undefined;
  readonly search?: string | undefined;
  readonly keyId?: string | undefined;
  readonly userId?: string | undefined;
  readonly workspaceId?: string | undefined;
  /** One call, by the request id its response returned. */
  readonly requestId?: string | undefined;
  readonly format?: ExportFormat | undefined;
}

function attributedQuery(f: AttributedFilters): Record<string, string | undefined> {
  return {
    since: f.since,
    until: f.until,
    status: f.status,
    provider: f.provider,
    model: f.model,
    agent: f.agent,
    project: f.project,
    tag: f.tag,
    search: f.search,
    keyId: f.keyId,
    userId: f.userId,
    workspaceId: f.workspaceId,
    requestId: f.requestId,
    format: f.format,
  };
}

// GET /observability/v1/usage/series. `since` is required: every series is
// over a bounded window (a minute interval up to 6 hours, an hour up to 31
// days, a day up to 400), in UTC buckets.
export interface UsageSeriesQuery extends AttributedFilters {
  readonly interval: UsageSeriesInterval;
  readonly since: string;
  readonly groupBy?: UsageGroupBy | undefined;
  /** How many groups get their own series (1–20); the rest fold into `__other__`. */
  readonly top?: number | undefined;
  readonly rankBy?: UsageSeriesRank | undefined;
}

export function usageSeriesRequest(query: UsageSeriesQuery): RequestSpec {
  return get('/observability/v1/usage/series' + queryString({
    interval: required(query.interval, 'interval'),
    ...attributedQuery(query),
    since: required(query.since, 'since'),
    groupBy: query.groupBy,
    top: query.top !== undefined ? String(query.top) : undefined,
    rankBy: query.rankBy,
  }));
}

// GET /observability/v1/calls: the spans themselves, newest first. `kind`
// defaults to both provider calls and gateway refusals.
export interface CallListFilters extends AttributedFilters {
  readonly kind?: 'provider_call' | 'gateway_request_outcome' | 'all' | undefined;
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
}

export function callsRequest(filters?: CallListFilters): RequestSpec {
  const f = filters ?? {};
  return get('/observability/v1/calls' + queryString({
    ...attributedQuery(f),
    kind: f.kind,
    cursor: f.cursor,
    limit: f.limit !== undefined ? String(f.limit) : undefined,
  }));
}

export function storeStatusRequest(): RequestSpec {
  return get('/observability/v1/status');
}

// --- time-range presets (pure, injectable clock) ----------------------------
//
// Per DASH0 there is NO server range enum: the client turns a preset into
// concrete ISO-8601 `since`/`until` timestamps. "All time" omits both. Computed
// against an injected `nowMs` so it is unit-tested against a fixed clock.

export type TimeRangePreset = 'all' | '1h' | '24h' | '7d' | '30d';

export interface TimeWindow {
  readonly since?: string;
  readonly until?: string;
}

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const PRESET_SPAN_MS: Readonly<Record<string, number>> = {
  '1h': HOUR_MS,
  '24h': 24 * HOUR_MS,
  '7d': 7 * DAY_MS,
  '30d': 30 * DAY_MS,
};

export function timeRangeWindow(preset: TimeRangePreset, nowMs: number): TimeWindow {
  const span = PRESET_SPAN_MS[preset];
  // 'all' (and any unknown preset) omits both bounds — the whole history.
  if (span === undefined) return {};
  return {
    since: new Date(nowMs - span).toISOString(),
    until: new Date(nowMs).toISOString(),
  };
}

// --- observability response parsers -----------------------------------------
//
// Narrow `unknown` JSON into the frozen DTO shapes. Tolerant like the existing
// parsers: a non-object top-level is a typed error, but individual fields are
// coerced (missing numbers → 0, missing arrays → [], missing strings → ''/null)
// so a store that is degraded or ships an additive field still renders. Text and
// capture-gated fields (`request`/`response`/`data`/`error.message`) are carried
// through only when PRESENT — their absence is the "capture off" signal.

// With user management on, the list also says how its amounts read
// (`money`); a gateway without it (the Python and Rust gateways) sends none,
// so it is carried only when present. Under `money: 'hidden'` the absent
// costs read as 0 here, and a view shows no amount at all in that mode.
export interface TraceListView {
  readonly data: ReadonlyArray<TraceSummary>;
  readonly summary: TraceScopeSummary;
  readonly next: string | null;
  readonly hasMore: boolean;
  readonly money?: MoneyMode;
}

export function parseTraceList(json: unknown): TraceListView {
  if (!isObject(json)) throw new ClientError('unexpected /observability/v1/traces response shape');
  const data = Array.isArray(json.data) ? json.data.map((r) => parseTraceSummary(r)) : [];
  const page = isObject(json.page) ? json.page : {};
  const money = parseMoneyMode(json.money);
  return {
    data,
    summary: parseTraceScopeSummary(json.summary),
    next: strOrNull(page.next),
    hasMore: page.hasMore === true,
    ...(money === undefined ? {} : { money }),
  };
}

export function parseTraceDetail(json: unknown): TraceDetail {
  if (!isObject(json)) throw new ClientError('unexpected trace detail response shape');
  const base = parseTraceSummary(json);
  const money = parseMoneyMode(json.money);
  return {
    ...base,
    captureText: json.captureText === true,
    calls: Array.isArray(json.calls) ? json.calls.map((c) => parseSpanDetail(c)) : [],
    events: Array.isArray(json.events) ? json.events.map((e) => parseTraceEvent(e)) : [],
    ...(money === undefined ? {} : { money }),
  };
}

// With user management on, rows and the summary carry `coverage`, and the
// response its `money` mode and `directory`; a gateway without it (the Python
// and Rust gateways) sends none of them, so each is carried only when
// present. Under `money: 'hidden'` the cost fields are absent from the wire
// and read as 0 here: a view shows no amount at all in that mode.
export interface UsageView {
  readonly data: ReadonlyArray<UsageRollupRow & { readonly coverage?: UsageCoverage }>;
  readonly summary: UsageScopeSummary & { readonly coverage?: UsageCoverage };
  readonly groupBy: UsageGroupBy;
  readonly window: UsageWindow;
  readonly next: string | null;
  readonly hasMore: boolean;
  readonly money?: MoneyMode;
  readonly directory?: AttributionDirectoryView;
}

export function parseUsage(json: unknown): UsageView {
  if (!isObject(json)) throw new ClientError('unexpected /observability/v1/usage response shape');
  const data = Array.isArray(json.data) ? json.data.map((r) => withCoverage(parseUsageRow(r), r)) : [];
  const page = isObject(json.page) ? json.page : {};
  const win = isObject(json.window) ? json.window : {};
  const money = parseMoneyMode(json.money);
  return {
    data,
    summary: withCoverage(parseUsageScopeSummary(json.summary), json.summary),
    groupBy: parseGroupBy(json.groupBy),
    window: { since: strOrNull(win.since), until: strOrNull(win.until) },
    next: strOrNull(page.next),
    hasMore: page.hasMore === true,
    ...(money === undefined ? {} : { money }),
    ...(isObject(json.directory) ? { directory: parseDirectory(json.directory) } : {}),
  };
}

function withCoverage<T extends object>(parsed: T, raw: unknown): T & { readonly coverage?: UsageCoverage } {
  return isObject(raw) && isObject(raw.coverage) ? { ...parsed, coverage: parseCoverage(raw.coverage) } : parsed;
}

const MONEY_MODES: ReadonlyArray<MoneyMode> = ['raw', 'hidden'];

function parseMoneyMode(value: unknown): MoneyMode | undefined {
  return typeof value === 'string' && (MONEY_MODES as ReadonlyArray<string>).indexOf(value) >= 0 ? (value as MoneyMode) : undefined;
}

function parseCoverage(value: unknown): UsageCoverage {
  const o = isObject(value) ? value : {};
  return {
    calls: num(o.calls, 0),
    usageReported: num(o.usageReported, 0),
    costReported: num(o.costReported, 0),
    errored: num(o.errored, 0),
  };
}

const ENTITY_STATES: ReadonlyArray<AttributionEntityState> = ['active', 'disabled', 'expired', 'revoked', 'deleted'];

function parseEntityRefs(value: unknown): Readonly<Record<string, AttributionEntityRef>> {
  const out: Record<string, AttributionEntityRef> = {};
  if (!isObject(value)) return out;
  for (const id of Object.keys(value)) {
    const ref = value[id];
    if (!isObject(ref)) continue;
    const state = typeof ref.state === 'string' && (ENTITY_STATES as ReadonlyArray<string>).indexOf(ref.state) >= 0 ? (ref.state as AttributionEntityState) : 'deleted';
    out[id] = { name: strOrNull(ref.name), state };
  }
  return out;
}

function parseDirectory(value: unknown): AttributionDirectoryView {
  const o = isObject(value) ? value : {};
  return { keys: parseEntityRefs(o.keys), users: parseEntityRefs(o.users), workspaces: parseEntityRefs(o.workspaces) };
}

const EMPTY_DIRECTORY: AttributionDirectoryView = { keys: {}, users: {}, workspaces: {} };

// Token totals whose cost may be withheld: `costUsd` is carried only when the
// wire sent a number, so a hidden amount never becomes a displayed 0.
function pricedTotals(o: Record<string, unknown>): Priced<TokenTotals> {
  const { costUsd: _costUsd, ...totals } = tokenTotals(o);
  return typeof o.costUsd === 'number' && isFinite(o.costUsd) ? { ...totals, costUsd: o.costUsd } : totals;
}

function parseSeriesPoint(value: unknown): UsageSeriesPoint {
  const o = isObject(value) ? value : {};
  return { ...pricedTotals(o), ...parseCoverage(o), rejected: num(o.rejected, 0) };
}

function parseSeries(value: unknown): UsageSeries {
  const o = isObject(value) ? value : {};
  const points: UsageSeriesBucketPoint[] = Array.isArray(o.points)
    ? o.points.map((point) => ({ ...parseSeriesPoint(point), bucket: isObject(point) ? str(point.bucket, '') : '' }))
    : [];
  return { name: str(o.name, ''), totals: parseSeriesPoint(o.totals), points };
}

const SERIES_INTERVALS: ReadonlyArray<UsageSeriesInterval> = ['minute', 'hour', 'day'];
const SERIES_RANKS: ReadonlyArray<UsageSeriesRank> = ['calls', 'costUsd', 'totalTokens'];

export function parseUsageSeries(json: unknown): UsageSeriesResponse {
  if (!isObject(json) || json.object !== 'usage_series') throw new ClientError('unexpected /observability/v1/usage/series response shape');
  const win = isObject(json.window) ? json.window : {};
  const groupBy = json.groupBy === null || json.groupBy === undefined ? null : parseGroupBy(json.groupBy);
  return {
    object: 'usage_series',
    apiVersion: 'v1',
    interval: typeof json.interval === 'string' && (SERIES_INTERVALS as ReadonlyArray<string>).indexOf(json.interval) >= 0 ? (json.interval as UsageSeriesInterval) : 'hour',
    window: { since: str(win.since, ''), until: str(win.until, '') },
    buckets: strings(json.buckets),
    groupBy,
    rankBy: typeof json.rankBy === 'string' && (SERIES_RANKS as ReadonlyArray<string>).indexOf(json.rankBy) >= 0 ? (json.rankBy as UsageSeriesRank) : 'calls',
    top: num(json.top, 0),
    series: Array.isArray(json.series) ? json.series.map(parseSeries) : [],
    summary: parseSeriesPoint(json.summary),
    money: parseMoneyMode(json.money) ?? 'hidden',
    directory: isObject(json.directory) ? parseDirectory(json.directory) : EMPTY_DIRECTORY,
  };
}

export interface CallListView {
  readonly data: ReadonlyArray<CallSummary>;
  readonly summary: AttributedUsageScopeSummary & { readonly refused: number };
  readonly money: MoneyMode;
  readonly directory: AttributionDirectoryView;
  readonly next: string | null;
  readonly hasMore: boolean;
}

const PRINCIPAL_KINDS: ReadonlyArray<SpanPrincipalKind> = ['personal', 'service', 'none'];

function requestedModelText(value: string): string {
  return Array.from(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')).slice(0, 128).join('');
}

function parseCall(value: unknown): CallSummary {
  const o = isObject(value) ? value : {};
  const error = isObject(o.error)
    ? {
        httpStatus: numOrNull(o.error.httpStatus),
        code: strOrNull(o.error.code),
        type: strOrNull(o.error.type),
        retryable: typeof o.error.retryable === 'boolean' ? o.error.retryable : null,
      }
    : null;
  return {
    ...pricedTotals(o),
    id: str(o.id, ''),
    trajectoryId: str(o.trajectoryId, ''),
    kind: o.kind === 'gateway_request_outcome' ? 'gateway_request_outcome' : 'provider_call',
    endpoint: str(o.endpoint, ''),
    provider: strOrNull(o.provider),
    model: strOrNull(o.model),
    ...(typeof o.requestedModel === 'string' ? { requestedModel: requestedModelText(o.requestedModel) } : {}),
    status: o.status === 'error' ? 'error' : 'ok',
    startedAt: str(o.startedAt, ''),
    endedAt: strOrNull(o.endedAt),
    durationMs: numOrNull(o.durationMs),
    finishReason: strOrNull(o.finishReason),
    error,
    keyId: strOrNull(o.keyId),
    userId: strOrNull(o.userId),
    workspaceId: strOrNull(o.workspaceId),
    principalKind: typeof o.principalKind === 'string' && (PRINCIPAL_KINDS as ReadonlyArray<string>).indexOf(o.principalKind) >= 0 ? (o.principalKind as SpanPrincipalKind) : null,
    usageReported: o.usageReported === true,
    costReported: o.costReported === true,
    tags: strings(o.tags),
  };
}

export function parseCallList(json: unknown): CallListView {
  if (!isObject(json)) throw new ClientError('unexpected /observability/v1/calls response shape');
  const page = isObject(json.page) ? json.page : {};
  const summary = isObject(json.summary) ? json.summary : {};
  return {
    data: Array.isArray(json.data) ? json.data.map(parseCall) : [],
    summary: { ...pricedTotals(summary), calls: num(summary.calls, 0), coverage: parseCoverage(summary.coverage), refused: num(summary.refused, 0) },
    money: parseMoneyMode(json.money) ?? 'hidden',
    directory: isObject(json.directory) ? parseDirectory(json.directory) : EMPTY_DIRECTORY,
    next: strOrNull(page.next),
    hasMore: page.hasMore === true,
  };
}

export function parseStoreStatus(json: unknown): StoreStatus {
  const o = isObject(json) ? json : {};
  const ingest = isObject(o.ingest) ? o.ingest : {};
  const retention = isObject(o.retention) ? o.retention : {};
  return {
    object: 'observability_status',
    apiVersion: 'v1',
    state: parseStoreState(o.state),
    enabled: o.enabled !== false,
    // Additive-optional: carried through only when the server sent a boolean, so
    // its absence (older servers) stays distinct from an explicit false.
    ...(typeof o.configEnabled === 'boolean' ? { configEnabled: o.configEnabled } : {}),
    captureText: o.captureText === true,
    traces: num(o.traces, 0),
    spans: num(o.spans, 0),
    oldestStartedAt: strOrNull(o.oldestStartedAt),
    newestStartedAt: strOrNull(o.newestStartedAt),
    storageBytes: numOrNull(o.storageBytes),
    retention: {
      maxAgeSeconds: numOrNull(retention.maxAgeSeconds),
      maxBytes: numOrNull(retention.maxBytes),
      maxTraces: numOrNull(retention.maxTraces),
      lastPrunedAt: strOrNull(retention.lastPrunedAt),
    },
    ingest: {
      queueDepth: num(ingest.queueDepth, 0),
      queueCapacity: num(ingest.queueCapacity, 0),
      droppedEvents: num(ingest.droppedEvents, 0),
      degraded: ingest.degraded === true,
      lastErrorAt: strOrNull(ingest.lastErrorAt),
    },
  };
}

function parseTraceSummary(value: unknown): TraceSummary {
  const o = isObject(value) ? value : {};
  return {
    id: str(o.id, ''),
    traceId: strOrNull(o.traceId),
    title: str(o.title, ''),
    status: str(o.status, ''),
    agentName: strOrNull(o.agentName),
    // Additive-optional: carried through only when the server sent them (absent
    // on older gateways), matching the DTO's optional `projectId`/`projectName`.
    ...(o.projectId !== undefined ? { projectId: strOrNull(o.projectId) } : {}),
    ...(o.projectName !== undefined ? { projectName: strOrNull(o.projectName) } : {}),
    endpoint: strOrNull(o.endpoint),
    providers: strings(o.providers),
    keyHash: strOrNull(o.keyHash),
    keyLabel: strOrNull(o.keyLabel),
    tags: strings(o.tags),
    startedAt: str(o.startedAt, ''),
    endedAt: strOrNull(o.endedAt),
    responseTimeMs: numOrNull(o.responseTimeMs),
    callCount: num(o.callCount, 0),
    toolCalls: num(o.toolCalls, 0),
    errors: num(o.errors, 0),
    ...tokenTotals(o),
    ...(typeof o.sessionSource === 'string' ? { sessionSource: o.sessionSource } : {}),
    ...(typeof o.clientTrajectoryId === 'string' ? { clientTrajectoryId: o.clientTrajectoryId } : {}),
  };
}

function parseTraceScopeSummary(value: unknown): TraceScopeSummary {
  const o = isObject(value) ? value : {};
  return {
    trajectories: num(o.trajectories, 0),
    errorTrajectories: num(o.errorTrajectories, 0),
    spans: num(o.spans, 0),
    ...tokenTotals(o),
    ...unpriced(o),
  };
}

function parseSpanDetail(value: unknown): SpanDetail {
  const o = isObject(value) ? value : {};
  const core: SpanDetail = {
    id: str(o.id, ''),
    trajectoryId: str(o.trajectoryId, ''),
    // A refusal names no provider or model; a row from before refusals were
    // recorded sends no kind and is a provider call.
    ...(o.kind === 'provider_call' || o.kind === 'gateway_request_outcome' ? { kind: o.kind } : {}),
    provider: strOrNull(o.provider),
    model: strOrNull(o.model),
    ...(typeof o.requestedModel === 'string' ? { requestedModel: requestedModelText(o.requestedModel) } : {}),
    agentName: strOrNull(o.agentName),
    endpoint: str(o.endpoint, ''),
    status: str(o.status, ''),
    keyHash: strOrNull(o.keyHash),
    keyLabel: strOrNull(o.keyLabel),
    startedAt: str(o.startedAt, ''),
    endedAt: strOrNull(o.endedAt),
    durationMs: numOrNull(o.durationMs),
    finishReason: strOrNull(o.finishReason),
    tags: strings(o.tags),
    requestSummary: parseRequestSummary(o.requestSummary),
    error: parseSpanError(o.error),
    captureText: o.captureText === true,
    ...tokenTotals(o),
    ...(isObject(o.reportedUsage) ? { reportedUsage: {
      inputTokens: numOrNull(o.reportedUsage.inputTokens),
      outputTokens: numOrNull(o.reportedUsage.outputTokens),
      totalTokens: numOrNull(o.reportedUsage.totalTokens),
      cachedInputTokens: numOrNull(o.reportedUsage.cachedInputTokens),
      cacheCreationInputTokens: numOrNull(o.reportedUsage.cacheCreationInputTokens),
      reasoningOutputTokens: numOrNull(o.reportedUsage.reasoningOutputTokens),
      costUsd: numOrNull(o.reportedUsage.costUsd),
    } } : {}),
  };
  // request/response are RAW TEXT: carried through ONLY when present (capture on).
  // toolCallNames are IDENTIFIERS (not gated) but still ADDITIVE-OPTIONAL: a
  // pre-tool-names gateway omits the field, so we carry it only when the wire
  // sent an array — an absent field then lets the UI fall back to counts-only.
  return {
    ...core,
    ...(Array.isArray(o.toolCallNames) ? { toolCallNames: strings(o.toolCallNames) } : {}),
    ...(o.request !== undefined ? { request: o.request } : {}),
    ...(o.response !== undefined ? { response: o.response } : {}),
  };
}

function parseRequestSummary(value: unknown): RequestSummary | null {
  if (!isObject(value)) return null;
  return {
    messageCount: num(value.messageCount, 0),
    hasTools: value.hasTools === true,
    hasImages: value.hasImages === true,
    hasReasoning: value.hasReasoning === true,
    toolCount: num(value.toolCount, 0),
  };
}

function parseSpanError(value: unknown): SpanError | null {
  if (!isObject(value)) return null;
  return {
    // Structured, always-present, secret-free.
    httpStatus: numOrNull(value.httpStatus),
    code: strOrNull(value.code),
    type: strOrNull(value.type),
    retryable: typeof value.retryable === 'boolean' ? value.retryable : null,
    // Freeform text is capture-gated: forward it only when the server sent it.
    ...(typeof value.message === 'string' ? { message: value.message } : {}),
  };
}

function parseTraceEvent(value: unknown): TraceEventDetail {
  const o = isObject(value) ? value : {};
  return {
    id: num(o.id, 0),
    requestId: str(o.requestId, ''),
    at: str(o.at, ''),
    stage: str(o.stage, ''),
    provider: str(o.provider, ''),
    model: str(o.model, ''),
    // data is capture-gated: forward only when present.
    ...(o.data !== undefined ? { data: o.data } : {}),
  };
}

function parseUsageRow(value: unknown): UsageRollupRow {
  const o = isObject(value) ? value : {};
  return {
    name: str(o.name, ''),
    calls: num(o.calls, 0),
    ...tokenTotals(o),
    ...unpriced(o),
  };
}

function parseUsageScopeSummary(value: unknown): UsageScopeSummary {
  const o = isObject(value) ? value : {};
  return {
    calls: num(o.calls, 0),
    ...tokenTotals(o),
    ...unpriced(o),
  };
}

const USAGE_GROUP_BYS: ReadonlyArray<UsageGroupBy> = ['agent', 'model', 'provider', 'key', 'tag', 'project', 'user', 'workspace'];

function parseGroupBy(value: unknown): UsageGroupBy {
  return typeof value === 'string' && (USAGE_GROUP_BYS as ReadonlyArray<string>).indexOf(value) >= 0
    ? (value as UsageGroupBy)
    : 'agent';
}

function parseStoreState(value: unknown): StoreState {
  return value === 'degraded' || value === 'disabled' ? value : 'ok';
}

// The flat token block shared by every row/summary DTO. Coerced field-by-field
// so a partial payload still yields a full, numeric `TokenTotals`.
function tokenTotals(o: Record<string, unknown>): TokenTotals {
  return {
    inputTokens: num(o.inputTokens, 0),
    outputTokens: num(o.outputTokens, 0),
    nonCachedInputTokens: num(o.nonCachedInputTokens, 0),
    cachedInputTokens: num(o.cachedInputTokens, 0),
    cacheCreationInputTokens: num(o.cacheCreationInputTokens, 0),
    reasoningOutputTokens: num(o.reasoningOutputTokens, 0),
    totalTokens: num(o.totalTokens, 0),
    costUsd: num(o.costUsd, 0),
  };
}

// Kept only when the server sends it, so a summary from an older server still
// reads as it did.
function unpriced(o: Record<string, unknown>): { readonly unpricedCalls?: number } {
  return typeof o.unpricedCalls === 'number' && isFinite(o.unpricedCalls) ? { unpricedCalls: o.unpricedCalls } : {};
}

// --- gateway refusals --------------------------------------------------------
//
// A refusal is a request the gateway turned away before calling any provider
// (an unknown model, a bad key, a spent budget). It is stored as a span of
// kind `gateway_request_outcome` with an HTTP status and a closed code, and no
// provider, model, tokens or text.

export function isRefusal(span: { readonly kind?: SpanDetail['kind'] }): boolean {
  return span.kind === 'gateway_request_outcome';
}

/** A trace with spans but no provider: a provider call always names one, so every span is a refusal. */
export function isRefusedTrace(trace: TraceSummary): boolean {
  return trace.callCount > 0 && trace.providers.length === 0;
}

/** "404 not_found", either half alone when only it is known, or null. */
export function refusalReason(error: { readonly httpStatus: number | null; readonly code: string | null } | null | undefined): string | null {
  const parts = [error?.httpStatus ?? null, error?.code ?? null].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join(' ');
}

/**
 * The window holding every span of the page's traces that could hold a
 * refusal (those with an error), for reading their refusals from the call
 * list: a trace's spans start between its start and its end. Open-ended when
 * one has not ended; null when no trace on the page has an error.
 */
export function refusalWindow(traces: readonly TraceSummary[]): { readonly since: string; readonly until?: string } | null {
  const errored = traces.filter((trace) => trace.errors > 0);
  if (errored.length === 0) return null;
  const since = errored.map((trace) => trace.startedAt).sort()[0]!;
  const ends = errored.map((trace) => trace.endedAt);
  if (ends.includes(null)) return { since };
  return { since, until: (ends as string[]).sort()[ends.length - 1]! };
}

/** The refusals a call list read for a page of traces, by trace. */
export interface RefusalTally {
  /** Each trace's newest refusal. */
  readonly newest: ReadonlyMap<string, CallSummary>;
  /** How many refusals each trace holds. */
  readonly counts: ReadonlyMap<string, number>;
  /** With more pages to read, the instant at or before which refusals may be missing; null when the list holds every one. */
  readonly partialThrough: string | null;
}

/** Tallies a newest-first call list of refusals by trace. */
export function tallyRefusals(list: { readonly data: readonly CallSummary[]; readonly hasMore: boolean }): RefusalTally {
  const newest = new Map<string, CallSummary>();
  const counts = new Map<string, number>();
  for (const call of list.data) {
    if (call.kind !== 'gateway_request_outcome') continue;
    if (!newest.has(call.trajectoryId)) newest.set(call.trajectoryId, call);
    counts.set(call.trajectoryId, (counts.get(call.trajectoryId) ?? 0) + 1);
  }
  const last = list.data.at(-1);
  return { newest, counts, partialThrough: list.hasMore && last !== undefined ? last.startedAt : null };
}

/** A trace's refusals as the call list has them (which names their keys), by span id, and the names it gave. */
export interface TraceRefusalCalls {
  readonly calls: ReadonlyMap<string, CallSummary>;
  readonly directory: AttributionDirectoryView;
}

/**
 * Reads the call-list rows of a trace's refusals. The list's search matches
 * the trace id as a substring, so other traces' refusals can share its pages:
 * this reads only the instants the refusals began at, page by page, until it
 * holds every one or the list ends. `read` sends a request and returns its
 * JSON.
 */
export async function readTraceRefusalCalls(
  traceId: string,
  refusals: readonly SpanDetail[],
  read: (spec: RequestSpec) => Promise<unknown>,
): Promise<TraceRefusalCalls> {
  const wanted = new Set(refusals.map((span) => span.id));
  const starts = refusals.map((span) => span.startedAt).sort();
  const calls = new Map<string, CallSummary>();
  let directory = EMPTY_DIRECTORY;
  let cursor: string | undefined;
  while (wanted.size > 0) {
    const page = parseCallList(await read(callsRequest({
      kind: 'gateway_request_outcome', search: traceId, since: starts[0], until: starts[starts.length - 1], limit: 200, cursor,
    })));
    for (const call of page.data) {
      if (call.trajectoryId === traceId && wanted.delete(call.id)) calls.set(call.id, call);
    }
    directory = {
      keys: { ...directory.keys, ...page.directory.keys },
      users: { ...directory.users, ...page.directory.users },
      workspaces: { ...directory.workspaces, ...page.directory.workspaces },
    };
    if (!page.hasMore || page.next === null) break;
    cursor = page.next;
  }
  return { calls, directory };
}

/**
 * The provider calls a trace made: its spans less its refusals. A refused
 * trace made none. Another has its refusals subtracted when the tally holds
 * all of them (every span of the trace began after anything the tally may
 * have left out); without that, every span counts.
 */
export function llmCallCount(trace: TraceSummary, tally?: RefusalTally): number {
  if (isRefusedTrace(trace)) return 0;
  if (tally === undefined || (tally.partialThrough !== null && trace.startedAt <= tally.partialThrough)) return trace.callCount;
  return Math.max(0, trace.callCount - (tally.counts.get(trace.id) ?? 0));
}

// A cost total over calls some of which recorded no cost.
export function formatCostTotal(usd: number, unpricedCalls: number | undefined): string {
  return unpricedCalls !== undefined && unpricedCalls > 0 ? `${formatCost(usd)} (partial)` : formatCost(usd);
}

// --- display formatters (pure, unit-tested) ---------------------------------
//
// Deterministic (UTC dates, no locale) so they are pinned by unit tests and
// render identically everywhere.

// Whole number with thousands separators: 1234 -> "1,234".
export function formatNumber(n: number): string {
  if (!isFinite(n)) return '0';
  const neg = n < 0;
  const s = String(Math.round(Math.abs(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return neg ? '-' + s : s;
}

// A count and its noun: (1, 'trace', 'traces') -> "1 trace"; (1204, ...) -> "1,204 traces".
export function formatCount(count: number, one: string, many: string): string {
  return formatNumber(count) + ' ' + (count === 1 ? one : many);
}

// Compact token count: <1000 verbatim, else k/M with up to one decimal.
// 950 -> "950", 12300 -> "12.3k", 4100000 -> "4.1M".
export function formatTokens(n: number): string {
  if (!isFinite(n)) return '0';
  const abs = Math.abs(n);
  if (abs < 1000) return String(Math.round(n));
  if (abs < 1e6) return oneDecimal(n / 1000) + 'k';
  return oneDecimal(n / 1e6) + 'M';
}

// Alias kept for the Usage table's `formatTokenCount` data-need naming.
export function formatTokenCount(n: number): string {
  return formatTokens(n);
}

// USD cost: <1000 as "$0.00", else "$1.23k".
export function formatCost(usd: number): string {
  if (!isFinite(usd)) return '$0.00';
  const abs = Math.abs(usd);
  if (abs === 0) return '$0.00';
  // Sub-cent costs are the NORM for single calls on cheap models — two decimals
  // would render every priced trace as $0.00 and hide that pricing works. Show
  // four decimals below a cent, and a floor marker below a hundredth of a cent.
  if (abs < 0.01) return abs < 0.00005 ? '<$0.0001' : '$' + usd.toFixed(4);
  if (abs < 1000) return '$' + usd.toFixed(2);
  return '$' + (usd / 1000).toFixed(2) + 'k';
}

// Duration: null -> "—", <1000ms -> "820ms", else "1.4s".
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !isFinite(ms)) return '—';
  if (ms < 1000) return Math.round(ms) + 'ms';
  return oneDecimal(ms / 1000) + 's';
}

// Input-token cell: all of the input, cache reads and writes included, with a
// note of how much of it was read from the cache, only when some was.
// (18500, 16800) -> "18.5k (16.8k cached)"; (12300, 0) -> "12.3k".
export function formatInputTokensWithCached(inputTokens: number, cachedInputTokens: number): string {
  const base = formatTokens(inputTokens);
  if (cachedInputTokens > 0) return base + ' (' + formatTokens(cachedInputTokens) + ' cached)';
  return base;
}

// Relative age against an injected clock: "just now" / "5m ago" / "3h ago" /
// "2d ago", falling back to an absolute date beyond 30 days. Bad/blank -> "—".
export function formatRelativeDate(iso: string | null | undefined, nowMs: number): string {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (isNaN(t)) return '—';
  let sec = Math.floor((nowMs - t) / 1000);
  if (sec < 0) sec = 0;
  if (sec < 60) return 'just now';
  if (sec < 3600) return Math.floor(sec / 60) + 'm ago';
  if (sec < 86400) return Math.floor(sec / 3600) + 'h ago';
  if (sec < 30 * 86400) return Math.floor(sec / 86400) + 'd ago';
  return formatAbsoluteDate(iso);
}

// Absolute UTC timestamp trimmed to the minute: "2026-07-17 12:34". Blank -> "—".
export function formatAbsoluteDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (isNaN(t)) return '—';
  return new Date(t).toISOString().slice(0, 16).replace('T', ' ');
}

// Rounds to at most one decimal and drops a trailing ".0": 12.34 -> "12.3",
// 1.0 -> "1". Used by the compact token/duration formatters.
function oneDecimal(x: number): string {
  return String(Math.round(x * 10) / 10);
}

// --- control events (/control/v1/*) request builders ------------------------
//
// The audit/operational journal read API. SEPARATE plane
// from /observability/v1 — never inference traces. Master-key gated like the
// rest of /control. Filters are AND-combined; the opaque `(journalId, sequence)`
// keyset cursor is echoed verbatim. Empty/undefined filters are omitted.

// Filters for GET /control/v1/events. All optional; `limit` defaults server-side.
export interface ControlEventFilters {
  readonly since?: string;
  readonly until?: string;
  readonly category?: string;
  readonly eventType?: string;
  readonly action?: string;
  readonly outcome?: string;
  readonly resourceType?: string;
  readonly resourceId?: string;
  readonly operationId?: string;
  readonly workspaceId?: string;
  readonly cursor?: string;
  readonly limit?: number;
}

export function controlEventsRequest(filters?: ControlEventFilters): RequestSpec {
  const f = filters ?? {};
  return get('/control/v1/events' + queryString({
    since: f.since,
    until: f.until,
    category: f.category,
    eventType: f.eventType,
    action: f.action,
    outcome: f.outcome,
    resourceType: f.resourceType,
    resourceId: f.resourceId,
    operationId: f.operationId,
    workspaceId: f.workspaceId,
    cursor: f.cursor,
    limit: f.limit !== undefined ? String(f.limit) : undefined,
  }));
}

export function controlEventDetailRequest(eventId: string): RequestSpec {
  return get('/control/v1/events/' + encodeURIComponent(required(eventId, 'eventId')));
}

// GET /control/v1/status — journal mode/health, retained range, queue depth,
// mutation readiness.
export function controlStatusRequest(): RequestSpec {
  return get('/control/v1/status');
}

// --- control event parsers --------------------------------------------------
//
// Narrow `unknown` JSON into the ControlEvent envelope. TOLERANT by contract:
// "a well-formed unknown event type/version is preserved, not fatal; one unknown
// event must not make the journal unreadable." So enum-valued fields
// (eventType/category/action/outcome/…) are carried through as-is rather than
// rejected — the redaction-native UI styles known values and shows unknowns
// verbatim. `data` is passed through faithfully (it is already a strict,
// secret-free allowlist at the producer) so the drawer's Raw tab is exact.

export interface ControlEventListView {
  readonly data: ReadonlyArray<ControlEvent>;
  readonly next: string | null;
  readonly hasMore: boolean;
  // Earliest retained cursor — lets the UI flag a retention gap.
  readonly earliest: string | null;
}

export function parseControlEventList(json: unknown): ControlEventListView {
  if (!isObject(json)) throw new ClientError('unexpected /control/v1/events response shape');
  const data = Array.isArray(json.data) ? json.data.map((e) => parseControlEvent(e)) : [];
  const page = isObject(json.page) ? json.page : {};
  return {
    data,
    next: strOrNull(page.next),
    hasMore: page.hasMore === true,
    earliest: strOrNull(page.earliest),
  };
}

export function parseControlEvent(value: unknown): ControlEvent {
  const o = isObject(value) ? value : {};
  const node = isObject(o.node) ? o.node : {};
  const scope = isObject(o.scope) ? o.scope : {};
  const actor = isObject(o.actor) ? o.actor : {};
  const correlation = isObject(o.correlation) ? o.correlation : {};
  // `severity`/`category`/`source`/`eventType`/`kind`/`authMethod` are carried
  // through as strings without enum-gating (tolerant reader). The casts satisfy
  // the DTO union; unknown values still render (styled as "unknown").
  return {
    schemaVersion: 1,
    eventType: str(o.eventType, '') as ControlEvent['eventType'],
    eventVersion: num(o.eventVersion, 1),
    eventId: str(o.eventId, ''),
    journalId: str(o.journalId, ''),
    sequence: num(o.sequence, 0),
    occurredAt: str(o.occurredAt, ''),
    recordedAt: str(o.recordedAt, ''),
    category: str(o.category, 'operational') as ControlEvent['category'],
    severity: str(o.severity, 'info') as ControlEvent['severity'],
    source: str(o.source, 'runtime') as ControlEvent['source'],
    node: {
      nodeId: str(node.nodeId, ''),
      replicaId: str(node.replicaId, ''),
      cellId: strOrNull(node.cellId),
      region: strOrNull(node.region),
    },
    scope: {
      tenantId: strOrNull(scope.tenantId),
      workspaceId: strOrNull(scope.workspaceId),
    },
    actor: {
      kind: str(actor.kind, 'system') as ControlEvent['actor']['kind'],
      id: strOrNull(actor.id),
      authMethod: str(actor.authMethod, 'none') as ControlEvent['actor']['authMethod'],
      ...(typeof actor.credentialId === 'string' ? { credentialId: actor.credentialId } : {}),
    },
    correlation: {
      operationId: str(correlation.operationId, ''),
      ...(typeof correlation.requestId === 'string' ? { requestId: correlation.requestId } : {}),
      ...(typeof correlation.correlationId === 'string' ? { correlationId: correlation.correlationId } : {}),
      ...(typeof correlation.causationEventId === 'string' ? { causationEventId: correlation.causationEventId } : {}),
    },
    ...(isObject(o.resource) ? { resource: parseControlResource(o.resource) } : {}),
    ...(isObject(o.revisions) ? { revisions: parseControlRevisions(o.revisions) } : {}),
    // `data` is a strict, secret-free allowlist at the producer; pass it through
    // verbatim (coerced to an object) so the Raw tab is faithful.
    data: (isObject(o.data) ? o.data : {}),
  };
}

function parseControlResource(o: Record<string, unknown>): ControlEventResource {
  return {
    type: str(o.type, 'config') as ControlEventResource['type'],
    id: str(o.id, ''),
  };
}

function parseControlRevisions(o: Record<string, unknown>): ControlEventRevisions {
  return {
    ...(typeof o.before === 'string' ? { before: o.before } : {}),
    ...(typeof o.candidate === 'string' ? { candidate: o.candidate } : {}),
    ...(typeof o.active === 'string' ? { active: o.active } : {}),
    ...(typeof o.durable === 'string' ? { durable: o.durable } : {}),
  };
}

// --- control status parser (GET /control/v1/status) -------------------------
//
// Narrows the journal health envelope for the Events tab's stat tiles + banner.
// Tolerant like the rest: a missing/garbage payload defaults to a safe, healthy-
// looking `local-required`/`on` shape with zeroed counters (the raw fetch having
// failed is handled by the caller). `mode`/`local` are carried through as strings
// so an added future value still renders.
export function parseControlStatus(json: unknown): ControlStatus {
  const o = isObject(json) ? json : {};
  return {
    object: 'control_status',
    apiVersion: 1,
    mode: str(o.mode, 'local-required') as ControlStatus['mode'],
    local: str(o.local, 'on') as ControlStatus['local'],
    mutationReady: o.mutationReady === true,
    unsafeOverride: o.unsafeOverride === true,
    writer: parseControlWriter(o.writer),
    journal: parseControlJournal(o.journal),
    queues: parseControlQueues(o.queues),
    exporters: Array.isArray(o.exporters) ? o.exporters.map((e) => parseControlExporter(e)) : [],
  };
}

function parseControlWriter(value: unknown): ControlWriterStatus {
  const o = isObject(value) ? value : {};
  return {
    owned: o.owned === true,
    conflict: o.conflict === true,
    ownerNodeId: strOrNull(o.ownerNodeId),
    ownerReplicaId: strOrNull(o.ownerReplicaId),
    ownerLanguage: strOrNull(o.ownerLanguage) as ControlWriterStatus['ownerLanguage'],
    lastHeartbeatAt: strOrNull(o.lastHeartbeatAt),
  };
}

function parseControlJournal(value: unknown): ControlJournalStatus {
  const o = isObject(value) ? value : {};
  return {
    journalId: strOrNull(o.journalId),
    generation: numOrNull(o.generation),
    retainedFromSequence: numOrNull(o.retainedFromSequence),
    retainedToSequence: numOrNull(o.retainedToSequence),
    segments: num(o.segments, 0),
    bytes: num(o.bytes, 0),
    oldestEventAgeSeconds: numOrNull(o.oldestEventAgeSeconds),
  };
}

function parseControlQueues(value: unknown): ControlQueueStatus {
  const o = isObject(value) ? value : {};
  return {
    auditQueueDepth: num(o.auditQueueDepth, 0),
    auditQueueCapacity: num(o.auditQueueCapacity, 0),
    operationalQueueDepth: num(o.operationalQueueDepth, 0),
    operationalQueueCapacity: num(o.operationalQueueCapacity, 0),
    droppedOperational: num(o.droppedOperational, 0),
  };
}

function parseControlExporter(value: unknown): ControlExporterStatus {
  const o = isObject(value) ? value : {};
  return {
    id: str(o.id, ''),
    origin: strOrNull(o.origin),
    state: str(o.state, 'ok') as ControlExporterStatus['state'],
    lagSeconds: numOrNull(o.lagSeconds),
    queueDepth: num(o.queueDepth, 0),
  };
}

// --- helpers ----------------------------------------------------------------

function del(url: string): RequestSpec {
  return { url, method: 'DELETE', headers: {} };
}

function required(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed === '') throw new ClientError(`${field} is required`);
  return trimmed;
}

function trimmedOrUndefined(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function stringOrThrow(value: unknown, err: () => ClientError): string {
  if (typeof value !== 'string') throw err();
  return value;
}

function badStatus(): ClientError {
  return new ClientError('unexpected /control/status response shape');
}

/** Stable download contracts, independent of table visibility and DTO additions. */
// Under `money: 'hidden'` a download carries no amount: an empty cell, and no
// `costUsd` in the JSON, never the 0 the parsed rows hold in its place.
function withoutHiddenCost<T extends { readonly costUsd: number }>(rows: readonly T[], money: MoneyMode | undefined): readonly (T | Omit<T, 'costUsd'>)[] {
  return money === 'hidden' ? rows.map(({ costUsd: _costUsd, ...row }) => row) : rows;
}

export function usageExport(groupBy: UsageGroupBy, rows: readonly UsageRollupRow[], money?: MoneyMode): { csv: string; json: string } {
  return {
    json: JSON.stringify({ groupBy, rows: withoutHiddenCost(rows, money) }, null, 2),
    csv: exportCsv(
      ['name', 'calls', 'inputTokens', 'cachedInputTokens', 'cacheCreationInputTokens', 'outputTokens', 'costUsd'],
      rows.map((row) => [row.name, row.calls, row.inputTokens, row.cachedInputTokens, row.cacheCreationInputTokens, row.outputTokens, money === 'hidden' ? '' : row.costUsd]),
    ),
  };
}

export function tracesExport(rows: readonly TraceSummary[], refusals?: RefusalTally, money?: MoneyMode): { csv: string; json: string } {
  return {
    json: JSON.stringify({ traces: withoutHiddenCost(rows, money), details: {} }, null, 2),
    csv: exportCsv(
      ['id', 'traceId', 'title', 'status', 'agent', 'project', 'startedAt', 'endedAt', 'responseTimeMs', 'llmCalls', 'toolCalls', 'errors', 'inputTokens', 'cachedInputTokens', 'outputTokens', 'costUsd', 'tags', 'providers'],
      rows.map((row) => [row.id, row.traceId, row.title, row.status, row.agentName, row.projectName || row.projectId || '', row.startedAt, row.endedAt, row.responseTimeMs, llmCallCount(row, refusals), row.toolCalls, row.errors, row.inputTokens, row.cachedInputTokens, row.outputTokens, money === 'hidden' ? '' : row.costUsd, row.tags.join('|'), row.providers.join('|')]),
    ),
  };
}

// --- attributed exports (user management on) --------------------------------
//
// The gateway's server-side CSV (`format=csv`) and the dashboard's own export
// build their rows here, so a download reads the same whichever made it. The
// column lists are the download contract: new columns are appended, never
// reordered. Under `money: 'hidden'` a row has no `costUsd` and its cell is
// empty, never 0.

/** What a reserved group name reads as; none of them is an id. */
export const RESERVED_GROUP_LABELS: Readonly<Record<string, string>> = {
  __unassigned__: 'Unassigned',
  __unattributed__: 'Before user management',
  __other__: 'Other',
  __all__: 'All',
};

/** The directory a group-by's names are ids in, if any. */
function namesFor(groupBy: UsageGroupBy | null, directory: AttributionDirectoryView): Readonly<Record<string, AttributionEntityRef>> | undefined {
  switch (groupBy) {
    case 'key':
      return directory.keys;
    case 'user':
      return directory.users;
    case 'workspace':
      return directory.workspaces;
    default:
      return undefined;
  }
}

/**
 * The label of a reserved group name, only where the gateway itself makes
 * that name: `__unassigned__` and `__unattributed__` in a person or
 * workspace report (whose names are ids, never caller text), `__all__` in an
 * ungrouped series, `__other__` as a series' fold. A tag, agent or project
 * is the caller's to name, so one called `__other__` (or `constructor`)
 * reads as itself.
 */
function reservedLabel(name: string, groupBy: UsageGroupBy | null, series: boolean): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(RESERVED_GROUP_LABELS, name)) return undefined;
  const made =
    name === '__other__' ? series
      : name === '__all__' ? series && groupBy === null
        : groupBy === 'user' || groupBy === 'workspace';
  return made ? RESERVED_GROUP_LABELS[name] : undefined;
}

/** A group's display name and state; a name the directory does not hold displays as itself. */
function groupLabel(name: string, groupBy: UsageGroupBy | null, directory: AttributionDirectoryView, series: boolean): readonly [string, string] {
  const reserved = reservedLabel(name, groupBy, series);
  if (reserved !== undefined) return [reserved, ''];
  const refs = namesFor(groupBy, directory);
  const ref = refs !== undefined && Object.prototype.hasOwnProperty.call(refs, name) ? refs[name] : undefined;
  return ref === undefined ? [name, ''] : [ref.name ?? '', ref.state];
}

function refName(id: string | null, refs: Readonly<Record<string, AttributionEntityRef>>): string {
  if (id === null || !Object.prototype.hasOwnProperty.call(refs, id)) return '';
  return refs[id]?.name ?? '';
}

const TOKEN_COLUMNS = ['inputTokens', 'cachedInputTokens', 'cacheCreationInputTokens', 'outputTokens', 'reasoningOutputTokens', 'totalTokens', 'costUsd'] as const;

function tokenCells(row: Priced<TokenTotals>): readonly unknown[] {
  return [row.inputTokens, row.cachedInputTokens, row.cacheCreationInputTokens, row.outputTokens, row.reasoningOutputTokens, row.totalTokens, row.costUsd];
}

function coverageCells(coverage: UsageCoverage): readonly unknown[] {
  return [coverage.usageReported, coverage.costReported, coverage.errored];
}

export const USAGE_ROLLUP_CSV_COLUMNS: readonly string[] = ['name', 'displayName', 'state', 'calls', 'usageReported', 'costReported', 'errored', ...TOKEN_COLUMNS];

export function usageRollupCsv(groupBy: UsageGroupBy, rows: readonly AttributedUsageRollupRow[], directory: AttributionDirectoryView): string {
  return exportCsv(USAGE_ROLLUP_CSV_COLUMNS, rows.map((row) => [row.name, ...groupLabel(row.name, groupBy, directory, false), row.calls, ...coverageCells(row.coverage), ...tokenCells(row)]));
}

/** Long format: one row per series per bucket that holds a call. */
export const USAGE_SERIES_CSV_COLUMNS: readonly string[] = ['bucket', 'name', 'displayName', 'state', 'calls', 'rejected', 'usageReported', 'costReported', 'errored', ...TOKEN_COLUMNS];

export function usageSeriesCsv(response: Pick<UsageSeriesResponse, 'groupBy' | 'series' | 'directory'>): string {
  const rows: unknown[][] = [];
  for (const series of response.series) {
    const label = groupLabel(series.name, response.groupBy, response.directory, true);
    for (const point of series.points) rows.push([point.bucket, series.name, ...label, point.calls, point.rejected, ...coverageCells(point), ...tokenCells(point)]);
  }
  rows.sort((left, right) => (left[0] === right[0] ? 0 : String(left[0]) < String(right[0]) ? -1 : 1));
  return exportCsv(USAGE_SERIES_CSV_COLUMNS, rows);
}

export const CALL_LIST_CSV_COLUMNS: readonly string[] = [
  'id', 'trajectoryId', 'kind', 'startedAt', 'durationMs', 'status', 'errorCode', 'httpStatus', 'provider', 'model',
  'keyId', 'keyName', 'userId', 'userName', 'workspaceId', 'workspaceName', 'principalKind',
  'inputTokens', 'outputTokens', 'totalTokens', 'costUsd',
];

// A call's tokens and cost are left empty where its provider reported none:
// an unpriced call is not a free one, and a refusal used nothing.
export function callListCsv(rows: readonly CallSummary[], directory: AttributionDirectoryView): string {
  return exportCsv(CALL_LIST_CSV_COLUMNS, rows.map((row) => [
    row.id, row.trajectoryId, row.kind, row.startedAt, row.durationMs, row.status, row.error?.code ?? '', row.error?.httpStatus ?? '', row.provider, row.model,
    row.keyId, refName(row.keyId, directory.keys), row.userId, refName(row.userId, directory.users), row.workspaceId, refName(row.workspaceId, directory.workspaces), row.principalKind,
    ...(row.usageReported ? [row.inputTokens, row.outputTokens, row.totalTokens] : ['', '', '']),
    row.costReported ? row.costUsd : '',
  ]));
}

/** The dashboard's download of an attributed rollup: the gateway's CSV, and the rows with their names as JSON. */
export function usageExportAttributed(groupBy: UsageGroupBy, rows: readonly AttributedUsageRollupRow[], directory: AttributionDirectoryView): { csv: string; json: string } {
  return {
    json: JSON.stringify({ groupBy, rows, directory }, null, 2),
    csv: usageRollupCsv(groupBy, rows, directory),
  };
}

function exportCsv(headers: readonly string[], rows: readonly (readonly unknown[])[]): string {
  return [headers.join(','), ...rows.map((row) => row.map(csvCell).join(','))].join('\n');
}

/**
 * One RFC 4180 cell, neutralised against spreadsheet formula injection (OWASP
 * "CSV Injection"): text that a spreadsheet would evaluate — a leading `=`, `+`,
 * `-` or `@`, also after leading whitespace, or a leading tab or carriage
 * return — gets an apostrophe prefix and is quoted. A formula leader after a
 * `;` or tab inside the text is prefixed too, for locales that split on those.
 * Finite typed numbers are the dashboard's own metrics, not ingested text, so
 * they stay bare numerics; NaN and ±Infinity export as an empty cell.
 */
export function csvCell(value: unknown): string {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  const raw = value == null ? '' : String(value);
  const inner = raw.replace(/([;\t]\s*)([=+\-@])/g, "$1'$2");
  const text = /^(?:[\t\r]|\s*[=+\-@])/.test(inner) ? "'" + inner : inner;
  return text !== raw || /[",\n\r]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export interface StatusView {
  readonly deploymentGroups: readonly { readonly groupId: string; readonly clientDialectId: string; readonly publicModelId: string; readonly enabled: boolean; readonly listed: boolean }[];
  readonly modelGroups: readonly { readonly modelGroupId: string; readonly publicModelId: string }[];
  readonly keyNames: readonly string[];
}

export function parseStatus(json: unknown): StatusView {
  if (!isObject(json) || !Array.isArray(json.keyNames) || !Array.isArray(json.deploymentGroups) || !Array.isArray(json.modelGroups)) throw badStatus();
  return {
    keyNames: json.keyNames.map((name) => stringOrThrow(name, badStatus)),
    deploymentGroups: json.deploymentGroups.map((group) => {
      if (!isObject(group) || typeof group.groupId !== 'string' || typeof group.clientDialectId !== 'string' || typeof group.publicModelId !== 'string' || typeof group.enabled !== 'boolean' || typeof group.listed !== 'boolean') throw badStatus();
      return { groupId: group.groupId, clientDialectId: group.clientDialectId, publicModelId: group.publicModelId, enabled: group.enabled, listed: group.listed };
    }),
    modelGroups: json.modelGroups.map((group) => {
      if (!isObject(group) || typeof group.modelGroupId !== 'string' || typeof group.publicModelId !== 'string') throw badStatus();
      return { modelGroupId: group.modelGroupId, publicModelId: group.publicModelId };
    }),
  };
}
