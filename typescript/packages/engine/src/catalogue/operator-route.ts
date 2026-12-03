/**
 * An operator route: a per-dialect ModelGroup with an operator strategy. Only it serves sealed
 * operations and template routes through its candidates and orders them by provider. A built-in
 * router also selects per dialect, but serves its public address alone.
 */
export function operatorRoute(modelGroup: { readonly candidateCoverage?: 'per-dialect' | undefined; readonly strategySource: 'reviewed' | 'operator' }): boolean {
  return modelGroup.candidateCoverage === 'per-dialect' && modelGroup.strategySource === 'operator';
}
