import { createCanonicalIdGenerator, type Annotation, type CanonicalResponseRequest, type FidelityPolicy, type OutputItem } from '@tokedex/core/ir';
import { isPublicSearchUrl } from '../shared/public-wire.js';
import { GEMINI_BUILT_IN_TOOLS_EXTENSION, type GeminiServerToolPart } from './built-in-tools.js';
import type { GeminiRequestContract } from './provider/request-options.js';

// The router admits only an unrestricted search on a deployment that supports
// it. Reuse the native extension so Google receives all the client functions
// alongside search. Google requires invocation reporting when combining them.
export function withGeminiSearch(
  request: CanonicalResponseRequest,
  policy: FidelityPolicy,
  contract: GeminiRequestContract,
): CanonicalResponseRequest {
  if (policy !== 'best_effort' || contract !== 'google.generate-content.request.v2' || request.tools == null) return request;
  const searches = request.tools.filter((tool) => tool.type === 'web_search');
  if (searches.length !== 1 || Object.keys(searches[0]!).some((key) => key !== 'type')
      || (request.toolChoice != null && request.toolChoice !== 'auto')
      || request.extensions?.[GEMINI_BUILT_IN_TOOLS_EXTENSION] !== undefined
      || request.extensions?.['google.gemini']?.tools !== undefined
      || request.extensions?.['google.gemini']?.toolConfig !== undefined) return request;
  return {
    ...request,
    tools: request.tools.filter((tool) => tool.type !== 'web_search'),
    extensions: {
      ...request.extensions,
      [GEMINI_BUILT_IN_TOOLS_EXTENSION]: { tools: [{ googleSearch: {} }], toolConfig: { includeServerSideToolInvocations: true } },
    },
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function webSource(chunk: unknown) {
  if (!isObject(chunk) || !isObject(chunk.web)) return;
  const { uri, title } = chunk.web;
  if (!isPublicSearchUrl(uri)) return;
  return { url: uri, title: typeof title === 'string' && title ? title : uri };
}

function searchSources(metadata: unknown) {
  if (!isObject(metadata) || !Array.isArray(metadata.groundingChunks)) return [];
  return metadata.groundingChunks.flatMap((chunk: unknown) => {
    const source = webSource(chunk);
    return source ? [{ type: 'url', url: source.url }] : [];
  });
}

type SearchItem = Extract<OutputItem, { type: 'web_search_call' }>;

// Google returns one pair of signed parts per search. Grounding arrives at
// the end of the candidate, often several frames after the call and response.
// Neither the signatures nor Google's rendered HTML belong in Responses.
export class GeminiSearchCalls {
  private readonly calls = new Map<string, { item: SearchItem; outputIndex: number; completed: boolean }>();

  private results = 0;
  private firstAnswerPart?: number;

  // Keep Google's source URL, including any redirect. A citation also
  // requires a provider-supplied span quoting this answer part exactly.
  annotations(metadata: unknown, text: string, partIndex: number, offset = 0): Annotation[] {
    if (!this.results) return [];
    this.firstAnswerPart ??= partIndex;
    if (!isObject(metadata) || !Array.isArray(metadata.groundingSupports)
        || !Array.isArray(metadata.groundingChunks) || !metadata.groundingSupports.length) return [];
    // Gemini uses UTF-8 byte offsets. Canonical offsets index JS strings.
    const positions = new Map([[0, 0]]);
    let bytes = 0;
    let units = 0;
    for (const char of text) {
      const point = char.codePointAt(0)!;
      bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
      units += char.length;
      positions.set(bytes, units);
    }
    const annotations = new Map<string, Annotation>();
    for (const support of metadata.groundingSupports as unknown[]) {
      if (!isObject(support) || !isObject(support.segment) || !Array.isArray(support.groundingChunkIndices)) continue;
      const { partIndex: target, startIndex = 0, endIndex, text: quote } = support.segment;
      // Unindexed spans refer to the start of the grounded answer. Never
      // stamp the same citation on repeated text in subsequent parts.
      if ((target === undefined ? this.firstAnswerPart : target) !== partIndex) continue;
      if (typeof startIndex !== 'number' || typeof endIndex !== 'number') continue;
      const start = positions.get(startIndex);
      const end = positions.get(endIndex);
      if (start === undefined || end === undefined || start >= end || text.slice(start, end) !== quote) continue;
      for (const index of support.groundingChunkIndices as unknown[]) {
        if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) continue;
        const source = webSource(metadata.groundingChunks[index]);
        if (!source) continue;
        annotations.set(JSON.stringify([source.url, start, end]), {
          type: 'url_citation', ...source, startIndex: offset + start, endIndex: offset + end,
        });
      }
    }
    return [...annotations.values()];
  }

  private streamIndex = -1;
  private textParts: { index: number; end: number }[] = [];
  private readonly pending = new Map<number, typeof this.textParts>();

  // Count native parts before translation coalesces search pairs and
  // adjacent answer parts. Only a later frame can continue the same part.
  streamPart(continuation = false, text?: string): void {
    const prior = this.textParts.at(-1);
    // A content-free signature carrier takes a native index of its own
    // without closing the canonical message.
    if (!continuation || (text !== undefined && prior?.index !== this.streamIndex)) this.streamIndex++;
    if (text === undefined) return;
    if (prior?.index === this.streamIndex) prior.end += text.length;
    else this.textParts.push({ index: this.streamIndex, end: (prior?.end ?? 0) + text.length });
  }

  // A later tool or thought ends the text deltas, but Gemini may provide
  // grounding only on the final candidate frame. Keep the native ranges
  // with their original message. Text before any result is never eligible.
  deferText(outputIndex: number): boolean {
    const parts = this.textParts;
    this.textParts = [];
    if (!this.results) return false;
    this.pending.set(outputIndex, parts);
    return true;
  }

  get pendingText() { return this.pending.keys(); }

  closeText(outputIndex: number, metadata: unknown, text: string): Annotation[] {
    const parts = this.pending.get(outputIndex);
    if (!parts) return [];
    this.pending.delete(outputIndex);
    let offset = 0;
    return parts.flatMap(({ index, end }) => {
      const part = this.annotations(metadata, text.slice(offset, end), index, offset);
      offset = end;
      return part;
    });
  }

  accept(part: Record<string, unknown>, kind: GeminiServerToolPart, assistantMessageId: string, outputIndex: number): SearchItem | undefined {
    const body = part[kind];
    if (!isObject(body) || body.toolType !== 'GOOGLE_SEARCH_WEB' || typeof body.id !== 'string')
      throw new TypeError('Expected a Google Search invocation with an id');
    if (kind === 'toolResponse') {
      const call = this.calls.get(body.id);
      // Vertex sends the matching id and type only. Search queries and
      // grounding follow on the candidate, without an inline response body.
      if (call === undefined || call.completed || (body.response !== undefined && (!isObject(body.response) || body.response.error !== undefined)))
        throw new TypeError('Invalid Google Search result or unmatched invocation');
      call.completed = true;
      this.results++;
      return undefined;
    }
    const queries = isObject(body.args) ? body.args.queries : undefined;
    if (kind !== 'toolCall' || this.calls.has(body.id) || !Array.isArray(queries) || queries.length === 0
        || !queries.every((query) => typeof query === 'string' && query !== ''))
      throw new TypeError('Invalid Google Search queries or duplicate invocation');
    const item: SearchItem = {
      type: 'web_search_call', id: createCanonicalIdGenerator().next('item'), idSource: 'router',
      assistantMessageId, status: 'in_progress',
      action: { type: 'search', query: queries[0], queries },
      extensions: { 'google.gemini': { toolType: body.toolType } },
    };
    this.calls.set(body.id, { item, outputIndex, completed: false });
    return item;
  }

  finish(metadata: unknown) {
    const sources = searchSources(metadata);
    return [...this.calls.values()].map(({ item, outputIndex, completed }, index) => {
      if (!completed) throw new TypeError('Missing Google Search result');
      // Grounding is candidate-wide. Report the aggregate once on the final
      // search rather than duplicating every source on every search.
      const action = sources.length > 0 && index === this.calls.size - 1 ? { ...item.action, sources } : item.action;
      return { outputIndex, item: { ...item, status: 'completed' as const, action } };
    });
  }
}
