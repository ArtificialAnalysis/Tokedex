import type { SensitiveValueResolver } from '../ir/provider-contract.js';
import type { CanonicalResponseRequest } from '../ir/request.js';
import type { FidelityIssue } from '../ir/fidelity-types.js';
import type { PromptCachePlacement } from '../provider.js';
import type { ResponseFidelityAdmission } from './options.js';
import type { Route, TokedexRouter } from '../router.js';
import { assertCanonicalResponseRequest } from '../ir/validate.js';
import { requestFidelityPolicy, localRequest, analyzeCandidate, effectiveProviderProfile, uniqueFidelityIssues } from './provider-admission.js';
import { fidelityDecision } from '../ir/fidelity.js';
import { admitRoute, admissionVeto, admittedProviderFailure } from './attempt.js';
import { extractRouterErrorData, materializeRouterError, ProviderError, ConfigurationError } from '../errors.js';
import { FidelityError } from '../ir/errors.js';

/** Options for `countInputTokens`. */
export interface InputTokenCountOptions {
  /** Aborts the count. */
  readonly signal?: AbortSignal;
  /** Request-scoped resolver for sensitive values the request refers to by handle. */
  readonly secrets?: SensitiveValueResolver;
  /** Whether the caller's public wire already placed prompt-cache breakpoints, so providers must not add their own. */
  readonly promptCachePlacement?: PromptCachePlacement;
  /** The same vetoable admission `respond` applies to the selected decision. */
  readonly admitFidelity?: ResponseFidelityAdmission;
  /** Milliseconds left before the call's deadline, when it has one; no count starts once none is left, as in `respond`. */
  readonly remainingMs?: () => number;
}

/** Result of `countInputTokens`. */
export interface InputTokenCount {
  /** Number of input tokens the request would use. */
  readonly inputTokens: number;
  /** True when no provider count was available and this is a local estimate. */
  readonly estimated: boolean;
  /** Route the count was made for. */
  readonly route: Route;
}

/**
 * Count the input tokens the first route able to serve this request would be
 * sent. The route is chosen the way `respond` chooses its first candidate, and
 * the provider counts what its encoder would put on the wire. A provider with
 * no counting endpoint gets a local estimate, flagged as such.
 */
export async function countInputTokens(
  router: TokedexRouter,
  request: CanonicalResponseRequest,
  options: InputTokenCountOptions = {},
): Promise<InputTokenCount> {
  assertCanonicalResponseRequest(request);
  const signal = options.signal ?? new AbortController().signal;
  const policy = requestFidelityPolicy(request);
  const unsupported: FidelityIssue[] = [];
  for (const route of router.routes) {
    const routedRequest: CanonicalResponseRequest = { ...request, model: route.model };
    const analysis = localRequest(() => analyzeCandidate(route.provider, routedRequest, policy));
    if (analysis.fidelity === "unsupported") {
      unsupported.push(...analysis.issues.filter((issue) => issue.fidelity === "unsupported"));
      continue;
    }
    const selected = fidelityDecision(effectiveProviderProfile(route.provider), analysis, policy);
    const { decision, ended } = await admitRoute(route, selected, signal, options);
    if (ended !== undefined) throw admissionVeto(ended);
    const count = route.provider.countInputTokens;
    if (count === undefined) {
      return { inputTokens: estimateCanonicalInputTokens(routedRequest), estimated: true, route };
    }
    let inputTokens: number;
    try {
      inputTokens = await count.call(route.provider, routedRequest, {
        signal,
        ...(options.remainingMs !== undefined ? { remainingMs: options.remainingMs } : {}),
        fidelity: decision,
        ...(options.secrets !== undefined ? { secrets: options.secrets } : {}),
        ...(options.promptCachePlacement !== undefined ? { promptCachePlacement: options.promptCachePlacement } : {}),
      });
    } catch (error) {
      // A count only sizes the caller's context budget, so an unavailable
      // counter degrades to the estimate. A refusal of the request stays one,
      // and so does a call that has ended: once it is cancelled or past its
      // deadline, the caller gets that failure, not an estimate.
      const ended = signal.aborted || (options.remainingMs !== undefined && options.remainingMs() <= 0);
      if (ended || !countUnavailable(error)) {
        const data = extractRouterErrorData(error);
        if (data?.kind === 'Provider' || data?.kind === 'Network') throw materializeRouterError(admittedProviderFailure(data, decision));
        throw error;
      }
      return { inputTokens: estimateCanonicalInputTokens(routedRequest), estimated: true, route };
    }
    if (!Number.isSafeInteger(inputTokens) || inputTokens < 0) {
      throw new ProviderError({
        kind: "Provider",
        subkind: "ServerError",
        provider: route.provider.name,
        model: route.model,
        invalidResponse: true,
        admittedFidelity: decision,
        message: `${route.provider.name}: token count is not a nonnegative integer`,
      });
    }
    return { inputTokens, estimated: false, route };
  }
  if (unsupported.length > 0) throw new FidelityError(uniqueFidelityIssues(unsupported), "request");
  throw new ConfigurationError({
    kind: "Configuration",
    subkind: "InvalidConfig",
    message: "countInputTokens: router has no routes",
  });
}

// Roughly four characters a token for text. Inline media is counted at a flat
// rate instead: its encoded length says nothing about what a model charges.
// Signatures and encrypted reasoning are opaque replay state, not prompt text.
const CHARACTERS_PER_TOKEN = 4;

const INLINE_MEDIA_TOKENS = 1_600;

const OPAQUE_STATE_KEY = /signature|encrypted/iu;

function countUnavailable(error: unknown): boolean {
  const data = extractRouterErrorData(error);
  if (data === undefined) return false;
  if (data.kind === "Network") return data.subkind !== "Abort";
  return data.kind === "Provider" && (
    data.invalidResponse === true
    || data.subkind === "RateLimit"
    || data.subkind === "ServerError"
    || data.subkind === "ServiceUnavailable"
  );
}

/** A provider-independent estimate of a request's input tokens. */
export function estimateCanonicalInputTokens(request: CanonicalResponseRequest): number {
  let characters = 0;
  let media = 0;
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      if (value.startsWith("data:")) media += 1;
      else characters += value.length;
    } else if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
    } else if (value !== null && typeof value === "object") {
      if ((value as { type?: unknown }).type === "base64") {
        media += 1;
        return;
      }
      for (const [key, entry] of Object.entries(value)) {
        if (OPAQUE_STATE_KEY.test(key)) continue;
        characters += key.length;
        visit(entry);
      }
    }
  };
  visit(request.instructions);
  visit(request.input);
  visit(request.tools);
  return Math.ceil(characters / CHARACTERS_PER_TOKEN) + media * INLINE_MEDIA_TOKENS;
}
