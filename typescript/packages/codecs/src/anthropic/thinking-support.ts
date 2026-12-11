// Anthropic runs adaptive thinking that names no effort at `high`, its default
// output effort, so that tier sizes the budget such a request falls back to.
export const ADAPTIVE_DEFAULT_EFFORT = 'high';

// Manual thinking budgets for named efforts on models without
// `output_config.effort` (the flat translator's table; `minimal` sits on
// Anthropic's 1024 floor). `none` stays an effort for the disabled block.
export const MANUAL_EFFORT_BUDGET_TOKENS = { minimal: 1024, low: 1024, medium: 4096, high: 16384 } as const satisfies Readonly<Partial<Record<string, number>>>;

// The same budgets as an ascending ladder. Anthropic counts thinking against
// `max_tokens` and wants the maximum to exceed the budget, so a stated
// maximum too small for the effort's own tier drops it to the largest tier
// that still leaves room for a reply.
export const MANUAL_EFFORT_BUDGET_LADDER: readonly number[] = [...new Set<number>(Object.values(MANUAL_EFFORT_BUDGET_TOKENS))].sort((a, b) => a - b);

// The manual budget that stands in for adaptive thinking at a named effort.
// An effort above the table's top tier (xhigh, max) has none of its own, but
// where the model also carries `output_config.effort` that effort is sent and
// sets the depth, so the budget only has to leave room for it: the top tier.
export function adaptiveManualBudgetTier(effort: string, outputEffortCarried: boolean): number | undefined {
  return MANUAL_EFFORT_BUDGET_TOKENS[effort as keyof typeof MANUAL_EFFORT_BUDGET_TOKENS]
    ?? (outputEffortCarried ? MANUAL_EFFORT_BUDGET_LADDER.at(-1) : undefined);
}

// A synthesized budget is the router's number, not the caller's, so a stated
// maximum caps it rather than refusing the pair outright. Below the 1024
// floor no budget fits, and `undefined` tells the caller to refuse pre-flight.
export function cappedManualBudget(tier: number, stated: number | null | undefined): number | undefined {
  const fits = (budget: number): boolean => stated == null || budget < stated;
  return fits(tier) ? tier : MANUAL_EFFORT_BUDGET_LADDER.filter(fits).at(-1);
}
