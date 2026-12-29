import type { TokedexRouter, Route } from '../router.js';
import type { CanonicalResponseRequest } from '../ir/request.js';
import type { ProviderContinuationTarget } from '../ir/continuation-types.js';
import type { ResponseContinuationSession, ResponseCallOptions } from './options.js';
import { sameLeaseTarget, responseContinuationTarget } from './route-target.js';
import { FidelityError } from '../ir/errors.js';
import {
  continuationIssue,
  type ContinuationResolution,
  mergedContinuationReferences,
  resolveContinuation,
  materializeContinuationReplay,
} from './continuation-resolution.js';
import { selectRoutes } from './route-selection.js';

async function sessionDispatchTarget(
  router: TokedexRouter,
  request: CanonicalResponseRequest,
  session: ResponseContinuationSession | undefined,
): Promise<{ target: ProviderContinuationTarget; route: Route } | undefined> {
  const target = await session?.resolveDispatchTarget?.(request);
  if (target === undefined) return undefined;
  const matches = router.routes.filter((route) => sameLeaseTarget(responseContinuationTarget(route), target));
  if (matches.length !== 1) throw new FidelityError([
    continuationIssue("router.continuation.affinity_unavailable", "$.input", "continuation session dispatch must identify exactly one registered route"),
  ], "request");
  return { target: structuredClone(target), route: matches[0]! };
}

/** The routes a request may take after its continuation is resolved, and the request to send them. */
export async function continuationRoutes(
  router: TokedexRouter,
  request: CanonicalResponseRequest,
  options: Pick<ResponseCallOptions, "continuation" | "continuationSession" | "routePolicy">,
) {
  const dispatch = await sessionDispatchTarget(router, request, options.continuationSession);
  const continuation: ContinuationResolution = dispatch !== undefined
    ? { references: mergedContinuationReferences(request, undefined) }
    : await resolveContinuation(router, request, options.continuation);
  request = materializeContinuationReplay(request, continuation);
  const selectedRoutes = (await selectRoutes(
    router,
    request,
    dispatch?.target ?? continuation.target,
    options.routePolicy,
  )).filter(({ route }) => dispatch === undefined || route === dispatch.route);
  if (dispatch !== undefined && selectedRoutes.length === 0) throw new FidelityError([
    continuationIssue("router.continuation.affinity_unavailable", "$.input", "continuation session dispatch was removed by route policy"),
  ], "request");
  return { request, continuation, selectedRoutes };
}
