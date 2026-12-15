import { AsyncLocalStorage } from "node:async_hooks";
import { isRecord } from "../clients/types.ts";
import {
  observeProviderSearch,
  type SearchObservation,
} from "./provider-search-units.ts";
import type { SearchWire } from "./search-preservation.ts";

type Tool = Record<string, unknown>;
const records = (value: unknown): Tool[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];

// Walk only protocol-defined tool containers. Function names, parameters,
// examples and prior search results are never declarations on this turn.
function searchTools(tools: Tool[]): Tool[] {
  const searches: Tool[] = [];
  const pending = [...tools];
  for (const tool of pending) {
    if (
      tool.type === "namespace" ||
      tool.type === "allowed_tools" ||
      tool.type === "tool_search" ||
      tool.type === "deferred"
    ) {
      // Both lists may be present. An empty config must not mask direct tools.
      for (const child of records(tool.tools)) pending.push(child);
      if (isRecord(tool.config)) {
        for (const child of records(tool.config.tools)) pending.push(child);
      }
    } else if (
      (typeof tool.type === "string" &&
        /^(?:deepseek_web_search|web_search(?:_|$))/u.test(tool.type)) ||
      isRecord(tool.googleSearch) ||
      isRecord(tool.google_search) ||
      isRecord(tool.googleSearchRetrieval) ||
      isRecord(tool.google_search_retrieval)
    ) {
      searches.push(tool);
    }
  }
  return searches;
}

function searchMode(searches: Tool[]): SearchWire {
  const [search] = searches;
  if (!search) return "absent";
  // One receipt cannot certify two declarations or an unknown variant.
  if (searches.length !== 1) return "unknown";
  if (
    typeof search.type === "string" &&
    !/^(?:deepseek_web_search|web_search(?:_preview)?(?:_\d+)?)$/u.test(
      search.type,
    )
  )
    return "unknown";
  return search.external_web_access === false ? "cached" : "live";
}

// A choice can request hosted search even without a corresponding tool.
// Count it on ingress, but never let a selector alone prove preservation.
export function inspectSearch(body: Record<string, unknown>) {
  const tools = records(body.tools);
  for (const item of [...records(body.input), ...records(body.instructions)]) {
    if (
      (item.type === "additional_tools" &&
        (item.role === "developer" || item.role === undefined)) ||
      item.type === "tool_search_output"
    ) {
      for (const tool of records(item.tools)) tools.push(tool);
    }
  }
  const declarations = searchTools(tools);
  if (isRecord(body.web_search_options))
    declarations.push({ type: "web_search" });
  const searches = declarations.length
    ? declarations
    : searchTools([body.tool_choice, body.toolChoice].filter(isRecord));
  return {
    search: searches[0],
    mode: searchMode(searches),
    selectorOnly: searches.length > 0 && !declarations.length,
  };
}

export function providerSearch(body: unknown): SearchWire {
  if (!isRecord(body)) return "unknown";
  const { mode, selectorOnly } = inspectSearch(body);
  return selectorOnly ? "unknown" : mode;
}

// Service-account token exchanges share the provider fetch implementation.
// Exempt only the catalogue-configured JWT grant, never arbitrary non-JSON.
function tokenExchange(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  endpoints: ReadonlySet<string>,
) {
  if (
    typeof input !== "string" ||
    !endpoints.has(input) ||
    init?.method !== "POST" ||
    typeof init.body !== "string" ||
    new Headers(init.headers).get("content-type") !==
      "application/x-www-form-urlencoded"
  )
    return false;
  const form = new URLSearchParams(init.body);
  return (
    form.get("grant_type") === "urn:ietf:params:oauth:grant-type:jwt-bearer" &&
    !!form.get("assertion")
  );
}

// Bind every transport attempt (including fallback) to its inbound request.
// Helpers can overlap and complete out of order. Keep only fixed labels,
// never provider URLs, headers, prompts, function arguments or search terms.
type Observation = {
  outgoing: SearchWire[];
  billing?: SearchObservation;
};

export class AgentProviderWire {
  private readonly active = new AsyncLocalStorage<Observation>();
  private readonly observations = new Map<string, Observation>();
  private readonly observeBilling: boolean;

  constructor({ observeBilling = false } = {}) {
    this.observeBilling = observeBilling;
  }

  observe = async (next: () => Promise<Response>): Promise<Response> => {
    const turn: Observation = { outgoing: [] };
    const response = await this.active.run(turn, next);
    const id = response.headers.get("x-tokedex-request-id");
    if (id) this.observations.set(id, turn);
    return response;
  };

  forRequest = (id: string) => this.observations.get(id)?.outgoing;
  searchUnitsFor = (id: string) => {
    const billing = this.observations.get(id)?.billing;
    billing?.finish?.();
    return billing?.units;
  };

  instrument(
    transport: typeof fetch,
    tokenEndpoints: ReadonlySet<string> = new Set(),
  ): typeof fetch {
    return async (input, init) => {
      const turn = this.active.getStore();
      if (turn && !tokenExchange(input, init, tokenEndpoints)) {
        let mode: SearchWire = "unknown";
        try {
          const body: unknown =
            typeof init?.body === "string"
              ? JSON.parse(init.body)
              : await new Request(
                  input instanceof Request ? input.clone() : input,
                  init,
                ).json();
          mode = providerSearch(body);
        } catch {
          // An unreadable request cannot establish preservation.
        }
        const attempt = turn.outgoing.push(mode);
        delete turn.billing;
        const response = await transport(input, init);
        // A superseded fallback attempt must never certify the serving one.
        if (
          this.observeBilling &&
          response.ok &&
          attempt === turn.outgoing.length &&
          (mode === "cached" || mode === "live")
        ) {
          turn.billing = {};
          return observeProviderSearch(response, turn.billing);
        }
        return response;
      }
      return transport(input, init);
    };
  }
}
