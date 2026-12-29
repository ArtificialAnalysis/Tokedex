import type { CanonicalResponse, CanonicalResponseRequest, InputItem, JsonObject, OutputItem } from '@tokedex/core/ir';

// Gemini's built-in tools run on Google's side. A request names them as Tool
// entries beside `functionDeclarations`; they have no canonical tool, so the
// public GenerateContent decoder carries each exact native Tool on the
// request's built-in tools extension, and only the Gemini encoder writes them.

/**
 * The request extension holding Gemini's built-in Tool entries (`tools`) and
 * the `toolConfig` fields they read, which the Gemini encoder adds beside the
 * declared functions and the function-calling mode. Unlike the `google.gemini`
 * passthrough, it is never spread onto the request body.
 */
export const GEMINI_BUILT_IN_TOOLS_EXTENSION = 'google.gemini.built-in-tools';

/** The built-in Gemini tools the gateway carries, each the one key of its Tool entry. */
export const GEMINI_BUILT_IN_TOOLS = ['googleSearch', 'urlContext', 'codeExecution', 'googleMaps'] as const;
export type GeminiBuiltInTool = (typeof GEMINI_BUILT_IN_TOOLS)[number];

/**
 * The Part kinds Google's side of a built-in tool returns: the code execution
 * ran and what it printed, and, when a request sets
 * `toolConfig.includeServerSideToolInvocations`, each server-side tool call
 * and its response. They have no canonical form, so they travel as opaque
 * `google.gemini` items, for the caller and for replay to Gemini.
 */
export const GEMINI_SERVER_TOOL_PARTS = ['executableCode', 'codeExecutionResult', 'toolCall', 'toolResponse'] as const;
export type GeminiServerToolPart = (typeof GEMINI_SERVER_TOOL_PARTS)[number];

type Problem = { readonly at: string; readonly reason: string };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): Problem | undefined {
  const stray = Object.keys(value).find((key) => !allowed.includes(key));
  return stray === undefined ? undefined : { at: `.${stray}`, reason: 'is not installed on this gateway' };
}

/**
 * The first problem with one built-in Tool's own config. Each field admitted
 * here is one Gemini's API was seen accepting. Google refuses `excludeDomains`,
 * which only Vertex AI serves, and the remaining fields change what comes back
 * (`searchTypes`) or carry credentials (`authConfig`), so they are refused too.
 */
export function builtInToolProblem(tool: GeminiBuiltInTool, value: unknown): Problem | undefined {
  if (!isObject(value)) return { at: '', reason: 'expected an object' };
  if (tool === 'urlContext' || tool === 'codeExecution') return onlyKeys(value, []);
  if (tool === 'googleMaps') {
    const stray = onlyKeys(value, ['enableWidget']);
    if (stray !== undefined) return stray;
    return value.enableWidget === undefined || typeof value.enableWidget === 'boolean' ? undefined : { at: '.enableWidget', reason: 'expected a boolean' };
  }
  const stray = onlyKeys(value, ['timeRangeFilter']);
  if (stray !== undefined) return stray;
  if (value.timeRangeFilter === undefined) return undefined;
  if (!isObject(value.timeRangeFilter)) return { at: '.timeRangeFilter', reason: 'expected an object' };
  const range = value.timeRangeFilter;
  const strayRange = onlyKeys(range, ['startTime', 'endTime']);
  if (strayRange !== undefined) return { at: `.timeRangeFilter${strayRange.at}`, reason: strayRange.reason };
  for (const key of ['startTime', 'endTime'] as const) {
    if (typeof range[key] !== 'string' || !RFC3339.test(range[key])) return { at: `.timeRangeFilter.${key}`, reason: 'expected an RFC 3339 timestamp' };
  }
  return undefined;
}

/** The first problem with a Gemini `toolConfig.retrievalConfig`, the user location Maps and Search ground on. */
export function retrievalConfigProblem(value: unknown): Problem | undefined {
  if (!isObject(value)) return { at: '', reason: 'expected an object' };
  const stray = onlyKeys(value, ['latLng', 'languageCode']);
  if (stray !== undefined) return stray;
  if (value.languageCode !== undefined && (typeof value.languageCode !== 'string' || value.languageCode === '')) return { at: '.languageCode', reason: 'expected a non-empty string' };
  if (value.latLng === undefined) return undefined;
  if (!isObject(value.latLng)) return { at: '.latLng', reason: 'expected an object' };
  const strayLatLng = onlyKeys(value.latLng, ['latitude', 'longitude']);
  if (strayLatLng !== undefined) return { at: `.latLng${strayLatLng.at}`, reason: strayLatLng.reason };
  const { latitude, longitude } = value.latLng;
  if (typeof latitude !== 'number' || !(latitude >= -90 && latitude <= 90)) return { at: '.latLng.latitude', reason: 'expected degrees from -90 to 90' };
  if (typeof longitude !== 'number' || !(longitude >= -180 && longitude <= 180)) return { at: '.latLng.longitude', reason: 'expected degrees from -180 to 180' };
  return undefined;
}

const SERVER_TOOL_FIELDS: Readonly<Record<GeminiServerToolPart, { readonly strings: readonly string[]; readonly required: readonly string[]; readonly objects: readonly string[] }>> = {
  executableCode: { strings: ['language', 'code', 'id'], required: ['language', 'code'], objects: [] },
  codeExecutionResult: { strings: ['outcome', 'output', 'id'], required: ['outcome'], objects: [] },
  toolCall: { strings: ['toolType', 'id'], required: ['toolType'], objects: ['args'] },
  toolResponse: { strings: ['toolType', 'id'], required: ['toolType'], objects: ['response'] },
};
/** Every member Gemini documents for the body of a server-side tool Part. */
export function serverToolMembers(kind: GeminiServerToolPart): readonly string[] {
  return [...SERVER_TOOL_FIELDS[kind].strings, ...SERVER_TOOL_FIELDS[kind].objects];
}
// Text a tool produced may be empty; a name or id may not.
const MAY_BE_EMPTY: ReadonlySet<string> = new Set(['code', 'output']);

/**
 * The first problem with a server-side tool Part. Each pairs with its partner
 * by `id`, and on Gemini 3 may carry the thought signature Google needs back.
 */
export function serverToolPartProblem(kind: GeminiServerToolPart, part: Record<string, unknown>): Problem | undefined {
  const stray = onlyKeys(part, [kind, 'thoughtSignature']);
  if (stray !== undefined) return stray;
  if (part.thoughtSignature !== undefined && (typeof part.thoughtSignature !== 'string' || part.thoughtSignature === '')) return { at: '.thoughtSignature', reason: 'expected a non-empty string' };
  const body = part[kind];
  if (!isObject(body)) return { at: `.${kind}`, reason: 'expected an object' };
  const fields = SERVER_TOOL_FIELDS[kind];
  const strayField = onlyKeys(body, [...fields.strings, ...fields.objects]);
  if (strayField !== undefined) return { at: `.${kind}${strayField.at}`, reason: strayField.reason };
  for (const key of fields.strings) {
    const field = body[key];
    if (field === undefined && !fields.required.includes(key)) continue;
    if (typeof field !== 'string') return { at: `.${kind}.${key}`, reason: 'expected a string' };
    if (field === '' && !MAY_BE_EMPTY.has(key)) return { at: `.${kind}.${key}`, reason: 'expected a non-empty string' };
  }
  for (const key of fields.objects) if (body[key] !== undefined && !isObject(body[key])) return { at: `.${kind}.${key}`, reason: 'expected an object' };
  return undefined;
}

/** The server-side tool Part kind a populated Gemini Part carries, if it carries one. */
export function serverToolPartKind(part: Record<string, unknown>): GeminiServerToolPart | undefined {
  return GEMINI_SERVER_TOOL_PARTS.find((kind) => part[kind] !== undefined);
}

/** Whether an item is a Gemini server-side tool Part kept as an opaque item. */
export function isGeminiServerToolItem(item: InputItem | OutputItem): item is Extract<InputItem, { type: 'opaque' }> & { readonly nativeType: GeminiServerToolPart } {
  return item.type === 'opaque' && item.dialect === 'google.gemini'
    && (GEMINI_SERVER_TOOL_PARTS as readonly string[]).includes(item.nativeType);
}

/** The built-in Tool entries a request carries on its built-in tools extension, in order. */
export function geminiBuiltInToolEntries(request: Pick<CanonicalResponseRequest, 'extensions'>): readonly JsonObject[] {
  const tools = request.extensions?.[GEMINI_BUILT_IN_TOOLS_EXTENSION]?.['tools'];
  return Array.isArray(tools) ? tools.filter((tool): tool is JsonObject => isObject(tool)) : [];
}

/** The built-in Gemini tools a request enables. */
export function geminiBuiltInTools(request: Pick<CanonicalResponseRequest, 'extensions'>): ReadonlySet<GeminiBuiltInTool> {
  return new Set(geminiBuiltInToolEntries(request).flatMap((tool) => GEMINI_BUILT_IN_TOOLS.filter((name) => tool[name] !== undefined)));
}

/** The built-in tool a server-side tool call's `toolType` names; undefined for a type no built-in here makes. */
export function builtInToolOfType(toolType: unknown): GeminiBuiltInTool | undefined {
  if (toolType === 'GOOGLE_SEARCH_WEB') return 'googleSearch';
  if (toolType === 'URL_CONTEXT') return 'urlContext';
  if (toolType === 'GOOGLE_MAPS') return 'googleMaps';
  return undefined;
}

/** The built-in tool a server-side tool Part belongs to. */
export function builtInToolOfPart(item: { readonly nativeType: GeminiServerToolPart; readonly data: JsonObject }): GeminiBuiltInTool | undefined {
  if (item.nativeType === 'executableCode' || item.nativeType === 'codeExecutionResult') return 'codeExecution';
  const body = item.data[item.nativeType];
  return isObject(body) ? builtInToolOfType(body.toolType) : undefined;
}

function searchCall(item: Record<string, unknown>) {
  if (item.type === 'web_search_call' && isObject(item.extensions)) {
    const google = item.extensions['google.gemini'];
    if (isObject(google) && google.toolType === 'GOOGLE_SEARCH_WEB' && isObject(item.action))
      return { maps: false, queries: item.action.queries };
  }
  if (item.type !== 'opaque' || item.dialect !== 'google.gemini' || item.nativeType !== 'toolCall' || !isObject(item.data)) return undefined;
  const call = item.data.toolCall;
  if (!isObject(call)) return undefined;
  const tool = builtInToolOfType(call.toolType);
  if (tool !== 'googleSearch' && tool !== 'googleMaps') return undefined;
  return { maps: tool === 'googleMaps', queries: isObject(call.args) ? call.args.queries : undefined };
}

function nonEmptyQueries(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((query): query is string => typeof query === 'string' && query.trim() !== '') : [];
}

/**
 * Google Search bills each distinct non-empty query per request. Grounding
 * can repeat calls or reveal more queries, and neither source is guaranteed
 * to show every billed query. Keep the text local to this attempt.
 */
export function createGeminiQueryTally() {
  const searched = new Set<string>();
  const grounded = new Set<string>();
  const otherCalls = new Map<string, readonly string[]>();
  let groundedMaps = 0;
  return {
    note(item: unknown): boolean {
      if (!isObject(item)) return false;
      const call = searchCall(item);
      if (!call) return false;
      const id = typeof item.id === 'string' && item.id !== '' ? item.id : `#${otherCalls.size}`;
      const queries = nonEmptyQueries(call.queries);
      // Keep the per-call count for Maps and a one-query estimate when
      // a tool invocation lacks its query list.
      if (call.maps || !Array.isArray(call.queries) || call.queries.length === 0) {
        otherCalls.set(id, queries);
      } else {
        otherCalls.delete(id);
        for (const query of queries) searched.add(query);
      }
      return true;
    },
    noteResponse(response: Pick<CanonicalResponse, 'extensions'>): void {
      const metadata = response.extensions?.['google.gemini']?.['groundingMetadata'];
      if (!isObject(metadata)) return;
      const queries = nonEmptyQueries(metadata.webSearchQueries);
      const chunks = metadata.groundingChunks;
      if (Array.isArray(chunks) && chunks.length && chunks.every((chunk) => isObject(chunk) && isObject(chunk.maps))) {
        groundedMaps = Math.max(groundedMaps, queries.length);
      }
      for (const query of queries) grounded.add(query);
    },
    count(): number {
      // Grounding can repeat both Search and Maps queries. The remaining
      // queries can also account for calls that supplied no query details.
      const extra = new Set(grounded);
      for (const query of searched) extra.delete(query);
      let maps = 0;
      let unnamed = 0;
      for (const queries of otherCalls.values()) {
        if (!queries.length) unnamed++;
        maps += queries.length;
        for (const query of queries) extra.delete(query);
      }
      return Math.max(groundedMaps, searched.size + maps + Math.max(unnamed, extra.size));
    },
  };
}

/** The query count for a single native or translated Gemini call. */
export function geminiToolCallQueries(item: unknown): number {
  const tally = createGeminiQueryTally();
  tally.note(item);
  return tally.count();
}

/** The Google Search and Maps queries a Gemini response's grounding lists in `webSearchQueries`, whichever tool ran them. */
export function geminiGroundedQueries(response: Pick<CanonicalResponse, 'extensions'>): number {
  const tally = createGeminiQueryTally();
  tally.noteResponse(response);
  return tally.count();
}

/** The visible Google Search and Maps query count for a complete response. */
export function geminiGroundingQueries(response: Pick<CanonicalResponse, 'output' | 'extensions'>): number {
  const tally = createGeminiQueryTally();
  for (const item of response.output) tally.note(item);
  tally.noteResponse(response);
  return tally.count();
}
