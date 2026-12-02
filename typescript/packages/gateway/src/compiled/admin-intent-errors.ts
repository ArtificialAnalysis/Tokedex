// Operator intent the installed catalogue cannot derive. Each is the edit's
// fault, not the gateway's, so admin routes answer them as 400s naming what to fix.

import { GatewayError } from '@tokedex/engine';
import { STRATEGY_TREE_LIMITS, type StrategyTreeError } from '@tokedex/provider-configuration';

export class AdminStrategyValidationError extends GatewayError {
  readonly problems: readonly StrategyTreeError[];
  constructor(problems: readonly StrategyTreeError[]) {
    super('BadRequest', `Invalid operator strategy: ${Math.min(problems.length, STRATEGY_TREE_LIMITS.errors)} problems`);
    this.problems = problems.slice(0, STRATEGY_TREE_LIMITS.errors);
  }
}

export function quote(value: string): string {
  return JSON.stringify(value.slice(0, 128));
}

/** Operator intent the installed catalogue cannot derive; the edit, not the gateway, is at fault. */
export class AdminIntentError extends GatewayError {
  constructor(message: string) {
    super('Configuration', message);
  }
}
/** A bounded, operator-facing reference diagnostic, safe to use in startup warnings. */
export class AdminSourceReferenceError extends AdminIntentError {
  constructor(sourceGroupId: string, clientDialectId?: string, address?: string) {
    super(
      `admin configuration references missing or incompatible reviewed source Group ${quote(sourceGroupId)}` +
        (address === undefined ? '' : ` for address ${quote(address)} on ${clientDialectId}`),
    );
  }
}
/** An entry's recorded reviewed holder is not the installed catalogue's. */
export class AdminAddressReferenceError extends AdminIntentError {
  constructor(clientDialectId: string, address: string, recorded: string | null, current: string | null) {
    super(
      `address ${quote(address)} on ${clientDialectId} ` +
        (current === null ? 'has no reviewed holder' : `is held by reviewed Group ${quote(current)}`) +
        `, but its entry says it replaces ${recorded === null ? 'no reviewed Group' : `Group ${quote(recorded)}`}; ` +
        'name the current holder in "replaces" to re-point it, or remove the entry',
    );
  }
}
/** `aa/` ids belong to the reviewed catalogue, which may add any of them in a later release. */
export class AdminReservedAddressError extends AdminIntentError {
  constructor(publicModelId: string) {
    super(`public model id ${quote(publicModelId)} starts with "aa/", ignoring case, which is reserved for the reviewed catalogue`);
  }
}
/** A ModelGroup the derivation or a compiler check refuses, named by its operator id. */
export class AdminModelGroupError extends AdminIntentError {
  constructor(modelGroupId: string, detail: string) {
    super(`ModelGroup ${quote(modelGroupId)}: ${detail}`);
  }
}
/** A ModelGroup's id names it, and nothing else, on every client dialect it serves. */
export class AdminModelGroupAddressError extends AdminIntentError {
  constructor(address: string, detail: string) {
    super(`public model id ${quote(address)} ${detail}; a ModelGroup's id names that ModelGroup, and nothing else, on every client dialect`);
  }
}
/** A disabled Group can serve neither a ModelGroup nor a fallback. */
export class AdminReferencedGroupError extends AdminIntentError {
  constructor(groupId: string, referrers: readonly string[], hint?: string) {
    super(`Group ${quote(groupId)} cannot be disabled while ${referrers.join(', ')} ${referrers.length === 1 ? 'uses' : 'use'} it${hint === undefined ? '' : `; ${hint}`}`);
  }
}
