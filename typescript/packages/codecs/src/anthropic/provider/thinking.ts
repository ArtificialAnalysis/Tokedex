import { type JsonValue, type CanonicalResponseRequest, FidelityError } from '@tokedex/core/ir';
import { type AnthropicMessagesWire, messagesWireSupport } from '../messages-wire.js';
import {
  MANUAL_EFFORT_BUDGET_TOKENS,
  cappedManualBudget,
  MANUAL_EFFORT_BUDGET_LADDER,
  ADAPTIVE_DEFAULT_EFFORT,
  adaptiveManualBudgetTier,
} from '../thinking-support.js';
import { hasNativeRequestEnvelope } from '../native/request-state.js';

export type AnthropicThinking = Readonly<Record<string, JsonValue>>;

// A named effort on a model that 400s on `output_config.effort` becomes the
// equivalent manual thinking budget, so analysis, constraints and the wire
// body all see one manual-thinking request. Effort-capable models, explicit
// modes and explicit budgets pass through untouched.
//
// Refusals are FidelityErrors so the analyzer can report them as candidate
// admission issues rather than aborting a Group; only `encodeAnthropicRequest`
// lets them escape, and only after the analysis has already cleared the route.
function withManualEffortBudget(request: CanonicalResponseRequest, wire: AnthropicMessagesWire | undefined): CanonicalResponseRequest {
  const reasoning = request.reasoning;
  if (reasoning == null || reasoning.mode != null || reasoning.budgetTokens != null) return request;
  const effort = reasoning.effort;
  // A numeric effort has no named tier and no Anthropic mapping at all; the
  // profile's own reasoning-effort analysis owns that refusal.
  if (effort == null || effort === 'none' || typeof effort !== 'string') return request;
  if (messagesWireSupport(wire, 'outputEffort', '$.reasoning') === 'accepted') return request;
  const refusal = (feature: string, relatedPaths?: readonly string[]): FidelityError => new FidelityError([{
    path: '$.reasoning.effort',
    ...(relatedPaths === undefined ? {} : { relatedPaths }),
    feature,
    fidelity: 'unsupported',
  }]);
  // With neither `output_config.effort` nor a `thinking` block, a named
  // effort cannot be expressed at all.
  if (messagesWireSupport(wire, 'thinkingBlock', '$.reasoning') === 'absent') {
    throw refusal(`reasoning effort "${effort}" on "${request.model}", which carries neither an output effort nor a thinking budget`);
  }
  const tier = MANUAL_EFFORT_BUDGET_TOKENS[effort as keyof typeof MANUAL_EFFORT_BUDGET_TOKENS];
  if (tier === undefined) {
    throw refusal(`reasoning effort "${effort}" on "${request.model}", which has no manual thinking tier for it`);
  }
  const budgetTokens = cappedManualBudget(tier, request.maxOutputTokens);
  if (budgetTokens === undefined) {
    throw refusal(
      `reasoning effort "${effort}" under a ${String(request.maxOutputTokens)}-token output maximum on "${request.model}", which leaves no room for the ${String(MANUAL_EFFORT_BUDGET_LADDER[0])}-token minimum thinking budget`,
      ['$.maxOutputTokens'],
    );
  }
  const { effort: _effort, ...rest } = reasoning;
  return { ...request, reasoning: { ...rest, budgetTokens } };
}

export const ADAPTIVE_MANUAL_BUDGET_DEGRADATION = 'provider.degradation.anthropic.adaptive_thinking_manual_budget';

// Adaptive thinking bound for a model that takes only a manual budget. Effort
// `none` contradicts the mode and a numeric effort has no tier, so both keep
// the refusals they already get instead of falling back.
function adaptiveOnManualThinkingModel(request: CanonicalResponseRequest, wire: AnthropicMessagesWire | undefined): boolean {
  const reasoning = request.reasoning;
  return reasoning?.mode === 'adaptive'
    && reasoning.budgetTokens == null
    && reasoning.effort !== 'none'
    && typeof reasoning.effort !== 'number'
    && messagesWireSupport(wire, 'adaptiveThinking', '$.reasoning') === 'absent';
}

// Adaptive thinking on a model without it becomes the manual budget of the
// requested effort, or of Anthropic's default effort when none is named,
// capped under a stated maximum exactly like a named effort's budget. The
// effort itself stays on the wire only where the model carries
// `output_config.effort`. This is lossy — the model thinks up to a fixed
// budget instead of choosing how much — so the analysis reports it as a
// degradation best effort has to approve.
//
// Refusals are FidelityErrors for the same reason as the named-effort
// fallback: the analysis turns them into candidate issues.
function withAdaptiveManualBudget(request: CanonicalResponseRequest, wire: AnthropicMessagesWire | undefined): CanonicalResponseRequest {
  const reasoning = request.reasoning;
  if (reasoning == null || !adaptiveOnManualThinkingModel(request, wire)) return request;
  const { mode: _mode, effort: requested, ...rest } = reasoning;
  // A model without a thinking block has no fallback for adaptive thinking.
  if (messagesWireSupport(wire, 'thinkingBlock', '$.reasoning') === 'absent') {
    throw new FidelityError([{
      path: '$.reasoning.mode',
      feature: `adaptive thinking on "${request.model}", which carries no thinking block`,
      fidelity: 'unsupported',
    }]);
  }
  const effort = requested ?? ADAPTIVE_DEFAULT_EFFORT;
  const tier = adaptiveManualBudgetTier(String(effort), requested != null && messagesWireSupport(wire, 'outputEffort', '$.reasoning') === 'accepted');
  if (tier === undefined) {
    throw new FidelityError([{
      path: '$.reasoning.effort',
      relatedPaths: ['$.reasoning.mode'],
      feature: `adaptive thinking at reasoning effort "${String(effort)}" on "${request.model}", which has no manual thinking tier for it`,
      fidelity: 'unsupported',
    }]);
  }
  const budgetTokens = cappedManualBudget(tier, request.maxOutputTokens);
  if (budgetTokens === undefined) {
    throw new FidelityError([{
      path: '$.reasoning.mode',
      relatedPaths: ['$.maxOutputTokens'],
      feature: `adaptive thinking under a ${String(request.maxOutputTokens)}-token output maximum on "${request.model}", which leaves no room for the ${String(MANUAL_EFFORT_BUDGET_LADDER[0])}-token minimum thinking budget`,
      fidelity: 'unsupported',
    }]);
  }
  const outputEffort = requested != null && messagesWireSupport(wire, 'outputEffort', '$.reasoning') === 'accepted' ? { effort: requested } : {};
  return { ...request, reasoning: { ...rest, mode: 'manual', budgetTokens, ...outputEffort } };
}

export const OUTPUT_EFFORT_OMITTED_DEGRADATION = 'provider.degradation.anthropic.output_effort_omitted';

export const THINKING_BUDGET_OMITTED_DEGRADATION = 'provider.degradation.anthropic.thinking_budget_omitted';

interface ThinkingRewrite {
  readonly request: CanonicalResponseRequest;
  readonly adaptiveBudgeted: boolean;
  readonly outputEffortOmitted: boolean;
  /** A thinking budget beside an output effort left out for a host that refuses the pair. */
  readonly budgetOmitted?: boolean;
}

// The output effort a request carries beside its thinking: the canonical
// effort, or the native output effort a manual budget keeps as an option.
function statedOutputEffort(request: CanonicalResponseRequest): unknown {
  return request.reasoning?.effort ?? request.providerOptions?.anthropic?.outputConfig?.['effort'];
}

// A host that refuses a thinking budget beside an output effort gets adaptive
// thinking at that effort instead, the form Messages ingress gives the pair.
// Losing the budget is the degradation.
function budgetBesideEffortRefused(request: CanonicalResponseRequest, wire: AnthropicMessagesWire | undefined): boolean {
  const effort = statedOutputEffort(request);
  return wire?.budgetWithEffort === 'refused' && request.reasoning?.budgetTokens != null
    && typeof effort === 'string' && effort !== 'none';
}

function withAdaptiveForRefusedPair(request: CanonicalResponseRequest, wire: AnthropicMessagesWire | undefined): CanonicalResponseRequest {
  if (!budgetBesideEffortRefused(request, wire)) return request;
  if (messagesWireSupport(wire, 'adaptiveThinking', '$.reasoning') !== 'accepted') {
    throw new FidelityError([{ path: '$.reasoning.budgetTokens', feature: `a thinking budget beside an output effort on "${request.model}", which takes neither the pair nor adaptive thinking`, fidelity: 'unsupported' }]);
  }
  const { budgetTokens: _budget, ...rest } = request.reasoning!;
  return { ...request, reasoning: { ...rest, mode: 'adaptive' } };
}

// Messages ingress turns `enabled` + `output_config.effort` into adaptive
// thinking at that effort and keeps the caller's budget beside it as a
// same-dialect thinking field. A model with adaptive thinking takes the
// adaptive form, as it always has. A model without it gets the caller's own
// budget back as manual thinking, and the effort only where the model
// carries `output_config.effort`: dropping it elsewhere is the degradation.
function withPairedManualBudget(request: CanonicalResponseRequest, wire: AnthropicMessagesWire | undefined): ThinkingRewrite {
  const unchanged = { request, adaptiveBudgeted: false, outputEffortOmitted: false };
  const reasoning = request.reasoning;
  const thinking = reasoning?.extensions?.['anthropic.messages'];
  const budgetTokens = thinking?.['budget_tokens'];
  if (reasoning == null || reasoning.mode !== 'adaptive' || typeof budgetTokens !== 'number') return unchanged;
  const { budget_tokens: _budget, ...thinkingFields } = thinking ?? {};
  const { 'anthropic.messages': _thinking, ...otherExtensions } = reasoning.extensions ?? {};
  const extensions = Object.keys(thinkingFields).length > 0 ? { ...otherExtensions, 'anthropic.messages': thinkingFields } : otherExtensions;
  const { extensions: _extensions, ...rest } = reasoning;
  const kept = { ...rest, ...(Object.keys(extensions).length > 0 ? { extensions } : {}) };
  if (messagesWireSupport(wire, 'adaptiveThinking', '$.reasoning') === 'accepted') {
    return { ...unchanged, request: { ...request, reasoning: kept }, budgetOmitted: wire?.budgetWithEffort === 'refused' };
  }
  const { effort, ...manual } = kept;
  const outputEffortOmitted = effort != null && messagesWireSupport(wire, 'outputEffort', '$.reasoning') === 'absent';
  return {
    request: { ...request, reasoning: { ...manual, mode: 'manual', budgetTokens, ...(effort == null || outputEffortOmitted ? {} : { effort }) } },
    adaptiveBudgeted: false,
    outputEffortOmitted,
  };
}

// The thinking rewrites the selected model's carriers need, in order. A
// preserved native request is replayed as its original body with the same
// manual-budget rewrite (see `rehydrateCompiledAnthropicRequest`), and its
// grammar never pairs a budget with an effort.
export function rewriteThinking(request: CanonicalResponseRequest, wire: AnthropicMessagesWire | undefined): ThinkingRewrite {
  if (hasNativeRequestEnvelope(request)) {
    // The replay makes the same change to the body (see `rehydrateCompiledAnthropicRequest`).
    const budgetOmitted = budgetBesideEffortRefused(request, wire);
    const adapted = withAdaptiveForRefusedPair(request, wire);
    const adaptiveBudgeted = adaptiveOnManualThinkingModel(adapted, wire);
    return { request: withManualEffortBudget(withAdaptiveManualBudget(adapted, wire), wire), adaptiveBudgeted, outputEffortOmitted: false, budgetOmitted };
  }
  const paired = withPairedManualBudget(request, wire);
  const budgetOmitted = paired.budgetOmitted === true || budgetBesideEffortRefused(paired.request, wire);
  const adapted = withAdaptiveForRefusedPair(paired.request, wire);
  const adaptiveBudgeted = adaptiveOnManualThinkingModel(adapted, wire);
  return { ...paired, request: withManualEffortBudget(withAdaptiveManualBudget(adapted, wire), wire), adaptiveBudgeted, budgetOmitted };
}

/** The same budget, effort and mode used by the encoder after admission. */
export function effectiveAnthropicThinking(request: CanonicalResponseRequest, wire: AnthropicMessagesWire): CanonicalResponseRequest {
  const sent = rewriteThinking(request, wire).request;
  const { mode, budgetTokens, effort, extensions } = sent.reasoning ?? {};
  if (wire.omittedReasoning !== 'adaptive' || mode != null || budgetTokens != null || effort === 'none' || extensions?.['anthropic.messages'] !== undefined) return sent;
  return { ...sent, reasoning: { ...sent.reasoning, mode: 'adaptive' } };
}

export function anthropicThinking(request: CanonicalResponseRequest, wire: AnthropicMessagesWire | undefined): AnthropicThinking | undefined {
  const mode = request.reasoning?.mode;
  const budget = request.reasoning?.budgetTokens;
  const display = request.reasoning?.display;
  const extension = request.reasoning?.extensions?.['anthropic.messages'];
  const effort = statedOutputEffort(request);
  const minimum = wire?.minimumThinkingBudgetWithoutEffort;
  if (minimum !== undefined && budget != null && budget < minimum && (typeof effort !== 'string' || effort === 'none')) {
    throw new FidelityError([{
      path: '$.reasoning.budgetTokens',
      feature: `thinking budget without an output effort must be at least ${String(minimum)}`,
      fidelity: 'unsupported',
    }]);
  }
  if (wire?.refusedEffortWithThinking !== undefined && effort === wire.refusedEffortWithThinking && (budget != null || mode === 'adaptive')) {
    throw new FidelityError([{
      path: '$.reasoning.effort',
      feature: `output effort "${effort}" alongside a thinking block`,
      fidelity: 'unsupported',
    }]);
  }
  if (request.reasoning?.effort === 'none') {
    const contradiction = mode != null
      ? { path: '$.reasoning.mode', feature: `${mode} thinking with reasoning effort none` }
      : budget != null
        ? { path: '$.reasoning.budgetTokens', feature: 'a thinking budget with reasoning effort none' }
        // A raw Responses field is refused by name, whatever the effort.
        : Object.keys(request.reasoning.extensions ?? {}).some((dialect) => dialect !== 'openai.responses')
          ? { path: '$.reasoning.extensions', feature: 'a reasoning extension with reasoning effort none' }
          : undefined;
    if (contradiction !== undefined) throw new FidelityError([{ ...contradiction, fidelity: 'unsupported' }]);
  }
  const mergeExtension = (typed: AnthropicThinking | undefined): AnthropicThinking | undefined => {
    if (extension === undefined) return typed;
    if (typed === undefined) {
      throw new FidelityError([{
        path: '$.reasoning.extensions.anthropic.messages',
        feature: 'reasoning extension without an Anthropic thinking mode',
        fidelity: 'unsupported',
      }]);
    }
    for (const key of Object.keys(extension)) {
      if (key in typed) {
        throw new FidelityError([{
          path: `$.reasoning.extensions.anthropic.messages.${key}`,
          feature: 'canonical field override',
          fidelity: 'unsupported',
        }]);
      }
    }
    return { ...typed, ...extension };
  };
  const typed = (type: 'enabled' | 'adaptive', budgetTokens?: number): AnthropicThinking => {
    const result: Record<string, JsonValue> = { type };
    if (budgetTokens !== undefined) result['budget_tokens'] = budgetTokens;
    if (display !== undefined) result['display'] = display;
    return result;
  };
  if (mode === 'adaptive') {
    if (budget != null) {
      throw new FidelityError([{
        path: '$.reasoning',
        feature: 'adaptive thinking with a manual token budget',
        fidelity: 'unsupported',
      }]);
    }
    return mergeExtension(typed('adaptive'));
  }
  if (budget != null) return mergeExtension(typed('enabled', budget));
  if (mode === 'manual') {
    throw new FidelityError([{
      path: '$.reasoning.budgetTokens',
      feature: 'manual thinking without a token budget',
      fidelity: 'unsupported',
    }]);
  }
  if (request.reasoning?.display != null) {
    throw new FidelityError([{
      path: '$.reasoning.display',
      feature: 'Anthropic thinking display without a thinking mode',
      fidelity: 'unsupported',
    }]);
  }
  if (request.reasoning?.effort === 'none' && extension === undefined) {
    const support = messagesWireSupport(wire, 'disabledThinking', '$.reasoning');
    if (support === 'refused') {
      throw new FidelityError([{
        path: '$.reasoning.effort',
        feature: `turning thinking off on "${request.model}"`,
        fidelity: 'unsupported',
      }]);
    }
    if (support === 'accepted') return { type: 'disabled' };
  }
  if (wire?.omittedReasoning === 'adaptive' && request.reasoning?.effort !== 'none' && extension === undefined) return typed('adaptive');
  return mergeExtension(undefined);
}
