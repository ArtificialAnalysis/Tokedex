import type {
  ObservabilityRequestContext,
  OtelCallExport,
} from "@tokedex/gateway";
import {
  nanoFromPicoCeil,
  priceUsage,
  type PricedUsage,
} from "@tokedex/provider-configuration/pricing";

type Pricing = ObservabilityRequestContext["pricing"];

/** A terminal provider call. Never persist raw trace events or user content. */
export interface AgentCharge {
  requestId: string;
  deploymentId?: string;
  costUsd?: number;
  failed: boolean;
  hasUsage: boolean;
  searchUnits: number;
  searchFeeUsd?: number;
  expectedCostUsd?: number;
}

/** Reprice the gateway's recorded units on the serving card. The billing
 * verifier separately checks those units against the provider response. */
export function agentCharge(
  { start, terminal }: OtelCallExport,
  pricing: Pricing,
): AgentCharge {
  const usage = terminal.usage;
  const dispatched = pricing?.dispatchedKey?.() ?? pricing?.key?.();
  const tools = pricing?.hostedCalls?.();
  const searchUnits = tools?.web_search ?? 0;
  const charge: AgentCharge = {
    requestId: start.requestId,
    ...(dispatched?.deploymentId !== undefined && {
      deploymentId: dispatched.deploymentId,
    }),
    ...(terminal.costUsd !== undefined && { costUsd: terminal.costUsd }),
    failed: "error" in terminal,
    hasUsage: usage !== undefined,
    searchUnits,
  };
  const at = pricing?.settledAt();
  if (
    !pricing ||
    !dispatched ||
    !usage ||
    at === undefined ||
    !tools ||
    !searchUnits
  )
    return charge;

  // Managed fallback may have separate usage and rate cards. Only the last
  // billed model incurs the hosted tool charge.
  const billed = pricing.billedAttempts?.();
  const attempts = billed?.length
    ? billed
    : [
        {
          model: pricing.key?.()?.model ?? dispatched.model,
          usage,
        },
      ];
  let nano = 0n;
  for (const [index, attempt] of attempts.entries()) {
    const model = attempt.model;
    if (!model) return charge;
    const key =
      model === dispatched.model
        ? dispatched
        : {
            provider: dispatched.provider,
            ...(dispatched.providerApiId !== undefined && {
              providerApiId: dispatched.providerApiId,
            }),
            model,
          };
    const card = pricing.pricer.prices(key, { at })[0]?.card;
    if (!card) return charge;
    const reported: PricedUsage = attempt.usage;
    const ttl = pricing.cacheTtlSeconds?.();
    const tokens = reported.cacheCreationInputTokens ?? 0;
    const final = index === attempts.length - 1;
    if (final) {
      const rate = card.toolCalls.web_search;
      if (rate === undefined) return charge;
      charge.searchFeeUsd = Number(rate * BigInt(searchUnits)) / 1e12;
    }
    nano += nanoFromPicoCeil(
      priceUsage(
        {
          ...reported,
          ...(tokens > 0 && ttl !== undefined && !reported.cacheCreationByTtl
            ? { cacheCreationByTtl: [{ ttlSeconds: ttl, tokens }] }
            : {}),
          ...(final ? { toolCalls: tools } : {}),
        },
        card,
      ),
    );
  }
  charge.expectedCostUsd = Number(nano) / 1e9;
  return charge;
}
