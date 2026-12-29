import { createCanonicalIdGenerator, type Annotation, type CanonicalResponse, type JsonObject, type OutputItem } from '@tokedex/core/ir';
import { isPublicSearchUrl as webUrl } from '../shared/public-wire.js';
import { webSearchUsage } from '../shared/web-search-usage.js';
import type { OpenAiChatHostConventions } from './provider/host-conventions.js';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// MiMo can bundle several searches into one set of citations. Its tool_usage
// counts calls, while page_usage counts pages returned by those calls.
export function chatSearchUsage(usage: unknown, conventions: OpenAiChatHostConventions) {
  if (conventions.webSearchTool !== 'web_search' || !record(usage)) return undefined;
  const report = usage['web_search_usage'];
  return record(report) ? webSearchUsage(report['tool_usage']) : undefined;
}

export interface ChatUrlCitation {
  readonly type: 'url_citation';
  readonly url_citation: { url: string; title: string; start_index: number; end_index: number };
}

// Chat clients can echo the full assistant message on the next turn. Its
// annotations are display metadata, never tool definitions or replay state.
export function chatCitationEcho(value: unknown, text: unknown): boolean {
  return Array.isArray(value) && value.every((row: unknown) => {
    if (!record(row) || row['type'] !== 'url_citation' || Object.keys(row).length !== 2 || typeof text !== 'string') return false;
    const citation = row['url_citation'];
    if (!record(citation) || Object.keys(citation).length !== 4 || !webUrl(citation['url']) || typeof citation['title'] !== 'string') return false;
    const start = citation['start_index'];
    const end = citation['end_index'];
    return typeof start === 'number' && Number.isInteger(start) && start >= 0
      && typeof end === 'number' && Number.isInteger(end) && end > start && end <= text.length;
  });
}

// Chat carries citations relative to a single message. The canonical offsets
// are relative to each text part. A source without a quoted span gets a link
// of its own, never an invented association with a sentence in the answer.
export function chatSearchOutput(response: CanonicalResponse) {
  const annotations: ChatUrlCitation[] = [];
  const cited = new Set<string>();
  const results = new Set<string>();
  let text = '';
  for (const item of response.output) {
    if (item.type === 'web_search_call' && item.status === 'completed') {
      const { type, url, sources } = item.action;
      if ((type === 'open_page' || type === 'find_in_page') && webUrl(url)) results.add(url);
      if (Array.isArray(sources)) {
        for (const source of sources) {
          if (record(source) && source['type'] === 'url' && webUrl(source['url'])) results.add(source['url']);
        }
      }
    }
    if (item.type !== 'message' || item.role !== 'assistant' || typeof item.content === 'string') continue;
    for (const part of item.content) {
      if (part.type !== 'output_text') continue;
      for (const annotation of part.annotations) {
        if (annotation.type !== 'url_citation' || !webUrl(annotation.url)) continue;
        const { startIndex, endIndex, url, title } = annotation;
        if (startIndex < 0 || endIndex <= startIndex || endIndex > part.text.length) {
          results.add(url);
          continue;
        }
        cited.add(url);
        annotations.push({ type: 'url_citation', url_citation: { url, title, start_index: text.length + startIndex, end_index: text.length + endIndex } });
      }
      text += part.text;
    }
  }
  let appendix = '';
  for (const url of results) {
    if (cited.has(url)) continue;
    let start = text.indexOf(url);
    if (start === -1) {
      appendix += appendix ? '\n' : text ? '\n\nSources:\n' : 'Sources:\n';
      start = text.length + appendix.length;
      appendix += url;
    }
    annotations.push({ type: 'url_citation', url_citation: { url, title: url, start_index: start, end_index: start + url.length } });
  }
  return { annotations, appendix };
}

function sources(urls: Iterable<string>): JsonObject[] {
  return [...new Set(urls)].map((url) => ({ type: 'url', url }));
}

export function isHostedName(name: unknown): name is 'web_search' | 'web_fetch' {
  return name === 'web_search' || name === 'web_fetch';
}

interface HostedCall {
  readonly id: string;
  readonly name: 'web_search' | 'web_fetch';
  args: string;
}

type SearchItem = Extract<OutputItem, { type: 'web_search_call' }>;

interface ResumedSearch {
  readonly outputIndex: number;
  readonly item: SearchItem;
  status?: 'completed' | 'failed';
}

interface Citation {
  readonly url: string;
  readonly title: string;
  readonly start?: number;
  readonly end?: number;
}

function hostedAction(call: HostedCall): JsonObject {
  const args: unknown = JSON.parse(call.args);
  if (record(args)) {
    if (call.name === 'web_search' && typeof args['query'] === 'string' && args['query'].trim()) {
      return { type: 'search', query: args['query'] };
    }
    if (call.name === 'web_fetch' && webUrl(args['url'])) return { type: 'open_page', url: args['url'] };
  }
  throw new TypeError('Incomplete server search arguments');
}

/** One candidate's provider evidence. Never infer a search from answer text or a client function call. */
export class ChatWebSearch {
  private readonly searches = new Map<string, JsonObject>();
  private emittedSearches = 0;
  private readonly citations = new Map<string, Citation>();
  private readonly round = new Map<number, HostedCall>();
  private readonly resumed = new Map<string, ResumedSearch>();
  private readonly streamedIds = new Set<string>();
  private awaitingContinuation = false;

  constructor(private readonly tool: NonNullable<OpenAiChatHostConventions['webSearchTool']>) {}

  // DigitalOcean streams the internal function arguments, the tool_calls
  // finish and then a fresh assistant turn in the same response. Those calls
  // belong to the provider. Never ask the client to execute them.
  clientCalls(calls: unknown): unknown {
    if (this.tool !== 'orchestrated' || !Array.isArray(calls)) return calls;
    return calls.filter((call: unknown) => {
      if (!record(call) || !record(call['function'])) return true;
      const index = call['index'];
      const fn = call['function'];
      const name = fn['name'];
      const id = call['id'];
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) throw new TypeError('Invalid tool call index');
      let pending = this.round.get(index);
      if (pending === undefined && isHostedName(name)) {
        if (typeof id !== 'string' || !id) throw new TypeError('Missing server tool call id');
        pending = { id, name, args: '' };
        this.round.set(index, pending);
      }
      if (pending === undefined) return true;
      if ((name && name !== pending.name) || (id && id !== pending.id)) throw new TypeError('Server tool call changed');
      if (typeof fn['arguments'] === 'string') pending.args += fn['arguments'];
      return false;
    });
  }

  endRound(reason: unknown, hasClientCalls: boolean): boolean {
    if (!this.round.size) return false;
    if (reason !== 'tool_calls' || hasClientCalls) {
      // The provider handed control back to the client without proving a search.
      this.round.clear();
      return false;
    }
    this.awaitingContinuation = true;
    return true;
  }

  resume(delta: Record<string, unknown>, assistantMessageId: string, outputIndex: number): SearchItem[] {
    if (!this.awaitingContinuation) return [];
    if (delta['role'] !== 'assistant') throw new TypeError('Missing server search continuation');
    // A fresh assistant only confirms that the provider took control.
    // Keep the attempt visible to clients and metering while we wait for
    // independent evidence from this round.
    const ids = createCanonicalIdGenerator();
    const items: SearchItem[] = [];
    for (const call of this.round.values()) {
      if (this.streamedIds.has(call.id) || this.searches.has(call.id)) continue;
      this.streamedIds.add(call.id);
      const item: SearchItem = {
        type: 'web_search_call', id: ids.next('item'), idSource: 'router', assistantMessageId,
        action: hostedAction(call), status: 'in_progress',
      };
      this.resumed.set(call.id, { item, outputIndex: outputIndex + items.length });
      items.push(item);
    }
    this.round.clear();
    // Citation offsets restart with each assistant turn. Keep the completed
    // searches across rounds, but never apply old spans to the new text.
    this.citations.clear();
    this.awaitingContinuation = false;
    return items;
  }

  finishRound() {
    // A web search without verifiable completion fails closed. The
    // enclosing assistant response can still complete normally.
    const ended = [...this.resumed.values()].map(({ item, outputIndex, status }) => ({
      outputIndex, item: { ...item, status: status ?? 'failed' as const },
    }));
    this.resumed.clear();
    return ended;
  }

  observe(message: Record<string, unknown>): void {
    // DeepSeek's terminal summary is shared by stream and buffered responses.
    // Intermediate server_tool_events have incomplete state and can repeat.
    const steps = message['server_tool_calls'];
    if (this.tool === 'deepseek_web_search' && Array.isArray(steps)) {
      for (const step of steps) {
        if (!record(step) || !Array.isArray(step['calls'])) continue;
        for (const call of step['calls']) {
          if (!record(call) || call['type'] !== 'deepseek_web_search' || call['status'] !== 'completed') continue;
          const id = call['id'];
          const action = call['action'];
          if (typeof id !== 'string' || !id || !record(action) || action['type'] !== 'search') continue;
          const queries = action['queries'];
          if (!Array.isArray(queries) || !queries.length || !queries.every((query) => typeof query === 'string')) continue;
          const results = call['sources'];
          const urls = Array.isArray(results) ? results.flatMap((row) => record(row) && webUrl(row['url']) ? [row['url']] : []) : [];
          this.searches.set(id, { type: 'search', query: queries[0]!, queries, sources: sources(urls) });
        }
      }
    }
    const annotations = message['annotations'];
    if (!Array.isArray(annotations)) return;
    for (const row of annotations) {
      if (!record(row)) continue;
      // On buffered replies DigitalOcean supplies the completed server calls
      // and citations as annotations, with no intermediate client function.
      if (this.tool === 'orchestrated' && row['type'] === 'tool_use' && record(row['tool_use'])) {
        const call = row['tool_use'];
        const id = call['call_id'];
        const args = call['arguments'];
        const name = call['name'];
        if (typeof id === 'string' && this.streamedIds.has(id)) {
          const pending = this.resumed.get(id);
          if (!pending || pending.status === 'failed') continue;
          if (call['status'] === 'failed') pending.status = 'failed';
          if (call['status'] === 'completed' && typeof args === 'string' && isHostedName(name)) {
            const action = hostedAction({ id, name, args });
            pending.status = action.type === pending.item.action.type && action.query === pending.item.action.query
              && action.url === pending.item.action.url ? 'completed' : 'failed';
          }
        } else if (call['status'] === 'completed' && typeof id === 'string' && id && typeof args === 'string' && isHostedName(name)) {
          this.searches.set(id, hostedAction({ id, name, args }));
        }
      }
      if (row['type'] !== 'url_citation') continue;
      const citation = this.tool === 'web_search' ? row : row['url_citation'];
      if (!record(citation) || !webUrl(citation['url'])) continue;
      const url = citation['url'];
      const title = typeof citation['title'] === 'string' ? citation['title'] : url;
      if (this.tool === 'web_search') this.citations.set(url, { url, title });
      else {
        const start = citation['start_index'];
        const end = citation['end_index'];
        if (typeof start !== 'number' || !Number.isInteger(start) || start < 0) continue;
        if (typeof end !== 'number' || !Number.isInteger(end) || end <= start) continue;
        this.citations.set(JSON.stringify([url, start, end]), { url, title, start, end });
      }
    }
  }

  takeCalls(assistantMessageId: string, final = true): Extract<OutputItem, { type: 'web_search_call' }>[] {
    // MiMo exposes the result set as flat citations. It supplies neither the
    // individual queries nor call IDs. Report one aggregate with those URLs.
    let actions: JsonObject[];
    if (this.tool === 'web_search') {
      if (!final || !this.citations.size || this.emittedSearches) return [];
      actions = [{ type: 'search', sources: sources(this.citations.keys()) }];
    } else {
      // Providers repeat completed calls in their terminal summary. Map
      // order keeps new IDs after every call already emitted.
      if (this.searches.size === this.emittedSearches) return [];
      actions = [...this.searches.values()].slice(this.emittedSearches);
    }
    this.emittedSearches += actions.length;
    const ids = createCanonicalIdGenerator();
    return actions.map((action) => ({
      type: 'web_search_call', id: ids.next('item'), idSource: 'router', assistantMessageId, status: 'completed', action,
    }));
  }

  annotations(text: string): Annotation[] {
    const annotations = [...this.citations.values()].flatMap<Extract<Annotation, { type: 'url_citation' }>>(({ url, title, start, end }) => {
      // MiMo has no character offsets. Only anchor a link actually present
      // in the answer. Other results are still available on the search item.
      const startIndex = start ?? text.indexOf(url);
      const endIndex = end ?? startIndex + url.length;
      if (startIndex < 0 || endIndex > text.length) return [];
      return [{ type: 'url_citation', url, title, startIndex, endIndex }];
    });
    if (this.resumed.size === 0) return annotations;
    // An unlabelled citation cannot prove which of several calls ran.
    if (this.resumed.size === 1 && annotations.length) {
      const [only] = this.resumed.values();
      if (only && !only.status && (only.item.action.type === 'search' ||
          annotations.some((annotation) => annotation.url === only.item.action.url))) only.status = 'completed';
    }
    return [...this.resumed.values()].some((entry) => entry.status === 'completed') ? annotations : [];
  }
}
