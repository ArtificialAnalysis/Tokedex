import { AllRoutesFailedError, type AttemptData, ConfigurationError, materializeRouterError, type RouterErrorData } from '../errors.js';
import { FidelityError } from '../ir/errors.js';
import type { FidelityIssue } from '../ir/fidelity-types.js';
import { continuationIssue, type ContinuationResolution } from './continuation-resolution.js';
import { uniqueFidelityIssues } from './provider-admission.js';

/** What a call learned from the routes it tried, none of which served it. */
interface FailedWalk {
  readonly continuation: ContinuationResolution;
  /** Routes whose provider could take the request. */
  readonly eligibleCandidates: number;
  readonly unsupportedCandidates: readonly FidelityIssue[];
  /** Request paths the leased target could not take. */
  readonly unavailablePaths: string[];
  readonly lastError: RouterErrorData | undefined;
  readonly failedRouteIndexes: ReadonlySet<number>;
  readonly attempts: AttemptData[];
}

/**
 * The error a call ends with when no route served it. A route retried in place
 * still failed as one route, so it keeps its own error.
 */
export function walkFailure(walk: FailedWalk, messages: { readonly noRoutes: string; readonly allFailed: string }): Error {
  const { continuation, lastError } = walk;
  if (walk.eligibleCandidates === 0 && continuation.target !== undefined) {
    return new FidelityError([
      continuationIssue(
        "router.continuation.affinity_unavailable",
        continuation.references[0]?.path ?? "$.input",
        "the leased provider continuation target is unavailable or cannot faithfully encode the request",
        walk.unavailablePaths,
        continuation.target.providerProfileId,
      ),
    ], "request");
  }
  if (walk.eligibleCandidates === 0 && walk.unsupportedCandidates.length > 0) {
    return new FidelityError(uniqueFidelityIssues(walk.unsupportedCandidates), "request");
  }
  if (lastError === undefined) return new ConfigurationError({ kind: "Configuration", subkind: "InvalidConfig", message: messages.noRoutes });
  if (walk.failedRouteIndexes.size === 1) return materializeRouterError(lastError);
  return new AllRoutesFailedError({ kind: "AllRoutesFailed", attempts: walk.attempts, message: messages.allFailed });
}
