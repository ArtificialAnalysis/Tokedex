// Keep this module dependency-free. The results job verifies the same redacted
// evidence as the runner, without installing the gateway or accessing keys.
export type AgentRequest = {
  status?: number;
  policy?: string;
  outgoingSearch?: readonly SearchWire[];
  /** Billable units observed on the serving provider response, before translation. */
  observedSearchUnits?: number;
  requestId?: string;
  deployment?: string;
  api: string;
  tools: number;
  search: string;
  domainFilter?: "allow" | "block" | "both";
  searchTranslation?: "omitted" | "cached-to-live" | "hosted";
  reasoning?: string;
  automatic: boolean;
};

export type SearchWire = "absent" | "cached" | "live" | "unknown";

export function preservationFailure(
  requests: readonly AgentRequest[],
  requireCached = false,
): string | undefined {
  if (!requests.length) return "Missing agent request evidence";
  if (
    requireCached &&
    !requests.some(
      ({ api, search }) => api === "responses" && search === "cached",
    )
  )
    return "Missing ordinary cached search declaration";
  for (const request of requests) {
    if (request.searchTranslation === "omitted")
      return "The gateway disclosed search omission";
    if (request.search === "absent") continue;
    if (request.search !== "cached" && request.search !== "declared")
      return "Unknown search declaration";
    if (request.status === 429)
      return "Rate limited on a turn requesting web search";
    if (
      !request.requestId ||
      !request.deployment ||
      !request.outgoingSearch?.length ||
      !request.status ||
      request.status < 200 ||
      request.status >= 300
    )
      return "Missing successful provider evidence for requested web search";
    const cached = request.search === "cached";
    const translated = request.searchTranslation === "cached-to-live";
    if (request.searchTranslation && request.policy !== "best_effort")
      return "Search approximation without best_effort";
    if (
      request.searchTranslation &&
      (cached ? !translated : request.searchTranslation !== "hosted")
    )
      return "Unexpected search translation";
    // Only the serving attempt supplies the response's fidelity header. A
    // fallback may switch between exact cached search and an allowed live
    // translation, but every attempted provider must still receive search.
    const beforeFallback = request.outgoingSearch.slice(0, -1);
    const incompatible = beforeFallback.some((wire) =>
      cached
        ? wire !== "cached" &&
          !(wire === "live" && request.policy === "best_effort")
        : wire !== "live",
    );
    const expected = cached && !translated ? "cached" : "live";
    if (incompatible || request.outgoingSearch.at(-1) !== expected)
      return "The provider request did not preserve the declared web search";
  }
  return undefined;
}
