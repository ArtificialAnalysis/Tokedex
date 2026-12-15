import type { AgentCharge } from "./agent-cost.ts";
import type { AgentReceipt } from "./coding-agent-pair.ts";

/** A search can precede the answer or be handed back through a tool. A
 * charge on that later turn, another deployment or an error proves nothing
 * about the search that established execution. */
export function verifySearchBilling(
  proof: AgentReceipt,
  charges: readonly AgentCharge[],
) {
  const turn = proof.requests.find(
    (r) => r.requestId === proof.searchRequestId,
  );
  if (
    !turn?.requestId ||
    !turn.deployment ||
    (turn.search !== "cached" && turn.search !== "declared")
  )
    return { status: "unverified" as const };
  const { observedSearchUnits } = turn;
  const matches = charges.filter(
    (c) =>
      !c.failed &&
      c.requestId === turn.requestId &&
      c.deploymentId === turn.deployment,
  );
  if (matches.length !== 1) return { status: "unverified" as const };
  const { costUsd, expectedCostUsd, searchUnits, searchFeeUsd, hasUsage } =
    matches[0]!;
  const values = {
    requestId: turn.requestId,
    costUsd,
    expectedCostUsd,
    observedSearchUnits,
    searchUnits,
    searchFeeUsd,
  };
  if (
    observedSearchUnits === undefined ||
    !Number.isSafeInteger(observedSearchUnits) ||
    observedSearchUnits < 1 ||
    !hasUsage ||
    !Number.isSafeInteger(searchUnits) ||
    searchUnits < 1 ||
    costUsd === undefined ||
    expectedCostUsd === undefined ||
    searchFeeUsd === undefined ||
    ![costUsd, expectedCostUsd, searchFeeUsd].every(
      (n) => Number.isFinite(n) && n >= 0,
    )
  )
    return { status: "unverified" as const, ...values };
  return {
    status:
      observedSearchUnits === searchUnits &&
      costUsd === expectedCostUsd &&
      costUsd >= searchFeeUsd
        ? ("verified" as const)
        : ("mismatch" as const),
    ...values,
  };
}
