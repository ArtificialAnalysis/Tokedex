/** No request makes more native calls than this, counting first calls, in-place retries and key moves. */
export const MAX_NATIVE_CALLS_PER_REQUEST = 16;

/**
 * Attempts charge every enclosing budget: a ModelGroup member's own cap sits
 * inside the ModelGroup's request budget.
 */
export interface RequestAttemptBudget {
  lastDeclaredApi?: string | undefined;
  readonly maximum: number;
  used: number;
  readonly parent?: RequestAttemptBudget;
}

/** Native calls each request has made, keyed by its outermost budget. */
const NATIVE_CALLS = new WeakMap<RequestAttemptBudget, { count: number }>();

function requestRoot(budget: RequestAttemptBudget): RequestAttemptBudget {
  return budget.parent === undefined ? budget : requestRoot(budget.parent);
}

/** The native calls the request a budget belongs to has made: first calls, in-place retries and key moves. */
export function nativeCalls(budget: RequestAttemptBudget): number {
  return NATIVE_CALLS.get(requestRoot(budget))?.count ?? 0;
}

export function countNativeCall(budget: RequestAttemptBudget): void {
  const root = requestRoot(budget);
  const calls = NATIVE_CALLS.get(root);
  if (calls === undefined) NATIVE_CALLS.set(root, { count: 1 });
  else calls.count += 1;
}

/** Whether a budget, or one above it, is spent, or its request has made the most native calls any request may. */
export function budgetExhausted(budget: RequestAttemptBudget): boolean {
  return budget.used >= budget.maximum || (budget.parent !== undefined && budgetExhausted(budget.parent))
    || (budget.parent === undefined && nativeCalls(budget) >= MAX_NATIVE_CALLS_PER_REQUEST);
}

function chargeBudget(budget: RequestAttemptBudget): void {
  budget.used += 1;
  if (budget.parent !== undefined) chargeBudget(budget.parent);
}

/** Whether one more provider attempt fits the request's budget, every budget above it, and the current Group's. */
export function attemptLeft(requestBudget: RequestAttemptBudget, groupBudget: RequestAttemptBudget): boolean {
  return !budgetExhausted(requestBudget) && groupBudget.used < groupBudget.maximum;
}

/** One visit to a deployment, or one key move inside it: it is charged to every budget and is a native call. */
export function chargeAttempt(requestBudget: RequestAttemptBudget, groupBudget: RequestAttemptBudget): void {
  chargeBudget(requestBudget);
  groupBudget.used += 1;
  countNativeCall(requestBudget);
}
