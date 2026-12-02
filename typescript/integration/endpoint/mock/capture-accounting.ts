import type { Ledger } from "./spend-guard.ts";

export type CaptureBudget = {
  stopUsd: number;
  providerStopsUsd: Record<string, number>;
  attestation: {
    reference: string;
    coverage: string;
    currentLedgerReference: string;
    ledgerUsdByProvider: Record<string, number>;
    outsideLedger: {
      provider: string;
      usd: number;
      attribution: string;
      sourceReference: string;
      basis: "spent" | "held" | "pending";
    }[];
  };
};

const dollars = (value: number) => Number.isFinite(value) && value >= 0;

/** Ledger liabilities and attested outside-ledger liabilities are disjoint. */
export function captureBudgetCheck(
  budget: CaptureBudget,
  provider: string,
  holdUsd: number,
  ledger?: Ledger,
) {
  if (
    !budget ||
    budget.stopUsd !== 1 ||
    !budget.attestation?.reference ||
    !budget.attestation.coverage ||
    !budget.attestation.currentLedgerReference ||
    !budget.providerStopsUsd ||
    !budget.attestation.ledgerUsdByProvider ||
    !Array.isArray(budget.attestation.outsideLedger) ||
    !dollars(holdUsd)
  )
    throw new Error(
      "capture requires the approved 1 USD stop and explicit liability attestation",
    );
  const baseline = budget.attestation.ledgerUsdByProvider;
  const totals: Record<string, number> = { ...baseline };
  if (!Object.hasOwn(baseline, provider))
    throw new Error("capture attestation omits selected provider");
  for (const value of Object.values(baseline))
    if (!dollars(value)) throw new Error("invalid attested ledger liability");
  if (ledger) {
    if (ledger.stopUsd !== budget.stopUsd || ledger.tripped)
      throw new Error("capture ledger stop mismatch or tripped");
    for (const key of Object.keys(totals)) totals[key] = 0;
    for (const entry of ledger.calls) {
      if (!dollars(entry.usd)) throw new Error("invalid ledger liability");
      totals[entry.provider] = (totals[entry.provider] ?? 0) + entry.usd;
    }
    for (const [key, usd] of Object.entries(baseline))
      if ((totals[key] ?? 0) + 1e-12 < usd)
        throw new Error(
          "capture ledger is below attested ledger liabilities; do not reclassify or omit prior spend",
        );
  }
  const runUsd =
    Object.values(totals).reduce((sum, usd) => sum + usd, 0) + holdUsd;
  if (runUsd > budget.stopUsd)
    throw new Error("capture new-run reservation exceeds aggregate stop");
  let externalLiabilityUsd = 0;
  for (const entry of budget.attestation.outsideLedger) {
    if (
      !entry.provider ||
      !entry.attribution ||
      !entry.sourceReference ||
      entry.sourceReference === budget.attestation.currentLedgerReference ||
      !["spent", "held", "pending"].includes(entry.basis) ||
      !dollars(entry.usd)
    )
      throw new Error("invalid outside-ledger liability");
    totals[entry.provider] = (totals[entry.provider] ?? 0) + entry.usd;
    externalLiabilityUsd += entry.usd;
  }
  totals[provider] = (totals[provider] ?? 0) + holdUsd;
  for (const [key, usd] of Object.entries(totals)) {
    const stop = budget.providerStopsUsd[key];
    if (
      !dollars(stop) ||
      stop <= 0 ||
      stop > 10 ||
      (key === provider && usd > stop)
    )
      throw new Error(`capture exceeds or lacks provider sublimit for ${key}`);
  }
  return { runUsd, externalLiabilityUsd, providerUsd: totals };
}
