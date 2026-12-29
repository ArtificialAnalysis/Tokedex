import type { CanonicalResponseRequest } from '@tokedex/core/ir';

export const CANONICAL_PARAMETER_EXTRACTORS: Readonly<Record<string, (request: CanonicalResponseRequest) => unknown>> = Object.freeze({
  'reasoning.mode': (request) => request.reasoning?.mode,
  'reasoning.effort': (request) => request.reasoning?.effort,
  'reasoning.summary': (request) => request.reasoning?.summary,
  'reasoning.context': (request) => request.reasoning?.context,
  'reasoning.thinking-budget-tokens': (request) => request.reasoning?.budgetTokens,
  'reasoning.include-thoughts': (request) => request.reasoning?.includeThoughts,
});

// The canonical location each behavior parameter is read from. A reviewed
// degradation names the same path, which is how a Group that binds no domain
// for a control can still admit the request and report the control dropped.
export const CANONICAL_PARAMETER_PATHS: Readonly<Record<string, string>> = Object.freeze({
  'reasoning.mode': '$.reasoning.mode',
  'reasoning.effort': '$.reasoning.effort',
  'reasoning.summary': '$.reasoning.summary',
  'reasoning.context': '$.reasoning.context',
  'reasoning.thinking-budget-tokens': '$.reasoning.budgetTokens',
  'reasoning.include-thoughts': '$.reasoning.includeThoughts',
});

export const CANONICAL_PARAMETER_REMOVERS: Readonly<Record<string, (reasoning: Record<string, unknown>) => void>> = Object.freeze({
  'reasoning.mode': (reasoning) => { delete reasoning.mode; },
  'reasoning.effort': (reasoning) => { delete reasoning.effort; },
  'reasoning.summary': (reasoning) => { delete reasoning.summary; },
  'reasoning.context': (reasoning) => { delete reasoning.context; },
  'reasoning.thinking-budget-tokens': (reasoning) => { delete reasoning.budgetTokens; },
  'reasoning.include-thoughts': (reasoning) => { delete reasoning.includeThoughts; },
});
