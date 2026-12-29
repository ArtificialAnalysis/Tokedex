import type { CanonicalResponseRequest, FidelityDecision, FidelityReasoningSettings } from '@tokedex/core/ir';
import { ReasoningEffortSchema } from '@tokedex/provider-configuration/schemas';
import type { CompiledDeployment } from '@tokedex/provider-configuration';
import { effectiveAnthropicThinking } from '@tokedex/codecs/anthropic';
import { deploymentMessagesWire } from '../bindings/messages-wire.js';

// Only reviewed scalar controls can enter a header. In particular, mode and
// native extensions are open-ended in the IR. Never copy the reasoning object.
export function reasoningSettings(request: CanonicalResponseRequest): FidelityReasoningSettings {
  const controls = request.reasoning;
  const paired = controls?.extensions?.['anthropic.messages']?.['budget_tokens'];
  const budget = controls?.budgetTokens ?? paired;
  const effort = controls?.effort ?? request.providerOptions?.anthropic?.outputConfig?.['effort'];
  const named = typeof effort === 'string' ? ReasoningEffortSchema.safeParse(effort).data : undefined;
  const level = typeof effort === 'number' && Number.isFinite(effort) ? effort : named;
  const budgetTokens = typeof budget === 'number' && Number.isFinite(budget) ? budget : undefined;
  const mode: unknown = budgetTokens !== undefined && (controls?.mode == null || paired !== undefined) ? 'manual' : controls?.mode;
  const summary = controls?.summary;
  const display = controls?.display;
  return {
    ...(mode === 'manual' || mode === 'adaptive' || mode === 'standard' || mode === 'pro' || mode === 'disabled' ? { mode } : {}),
    ...(level === undefined ? {} : { effort: level }),
    ...(budgetTokens === undefined ? {} : { budgetTokens }),
    ...(summary === 'auto' || summary === 'concise' || summary === 'detailed' ? { summary } : {}),
    ...(display === 'summarized' || display === 'omitted' ? { display } : {}),
  };
}

function describe(settings: FidelityReasoningSettings): string {
  return Object.entries(settings).map(([name, value]) => `${name}=${String(value)}`).join(', ') || 'provider default';
}

const reasoningPaths = new Set(['$.reasoning.mode', '$.reasoning.effort', '$.reasoning.budgetTokens', '$.reasoning.summary', '$.reasoning.display']);

/** Combine Group changes and codec rewrites once, after selecting this attempt. */
export function reportReasoningChanges(
  decision: FidelityDecision,
  requested: FidelityReasoningSettings | undefined,
  prepared: CanonicalResponseRequest,
  messagesHost: CompiledDeployment | undefined,
): FidelityDecision {
  if (!decision.degradations.some((loss) => reasoningPaths.has(loss.path))) return decision;
  const effective = { ...reasoningSettings(messagesHost === undefined ? prepared
    : effectiveAnthropicThinking(prepared, deploymentMessagesWire(messagesHost))) };
  for (const loss of decision.degradations) {
    if (loss.path === '$.reasoning.summary') {
      if (loss.action === 'approximate' && loss.target === 'xai.detailed_summary') effective.summary = 'detailed';
      else delete effective.summary;
    }
    if (loss.path === '$.reasoning.display' && loss.action === 'omit') delete effective.display;
    if (loss.path === '$.reasoning.mode' && loss.action === 'provider_default') delete effective.mode;
  }
  const reasoning = { requested: requested ?? {}, effective };
  const details = ` Requested ${describe(reasoning.requested)}. Effective ${describe(effective)}.`;
  return { ...decision, degradations: decision.degradations.map((loss) => reasoningPaths.has(loss.path)
    ? { ...loss, reasoning, reason: loss.reason + details } : loss) };
}
