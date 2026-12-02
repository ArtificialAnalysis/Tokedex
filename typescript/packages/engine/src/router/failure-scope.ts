import type { RouterErrorData } from '@tokedex/core';

export type KeyFailureScope = 'slot' | 'route' | 'rate-limit';

/**
 * What a failure says about the provider key that sent the request, where its
 * credential slot holds several keys. `slot`: the provider refused the key or
 * its account, so the key is bad on every deployment of its slot. `route`: a
 * permission refusal, which may concern one model, so the key is bad on this
 * deployment only. `rate-limit`: the key was rate limited here. Undefined
 * says nothing about the key, as a malformed response never does.
 */
export function keyFailureScope(data: RouterErrorData): KeyFailureScope | undefined {
  if (data.kind !== 'Provider' || data.invalidResponse === true) return undefined;
  if (data.credentialFault === true) return 'slot';
  if (data.subkind === 'RateLimit') return 'rate-limit';
  if (data.statusCode === 401 || data.subkind === 'Authentication' || data.statusCode === 402 || data.statusCode === 412) return 'slot';
  if (data.statusCode === 403 || data.subkind === 'PermissionDenied') return 'route';
  return undefined;
}
