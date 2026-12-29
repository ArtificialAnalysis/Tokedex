// What made a tool call: `direct` is the model itself, and `program` a program
// the provider runs, which resumes only if the call's result names it.
import type { InputItem, JsonObject } from '@tokedex/core/ir';

function callerOf(item: object): JsonObject | undefined {
  return (item as { readonly caller?: JsonObject }).caller;
}

/**
 * Whether `caller` says more than that the model made the call. An item with no
 * `caller` says that too, so an API with no field for it loses nothing when
 * `direct` is left out.
 */
export function namesCaller(item: object): boolean {
  const caller = callerOf(item);
  return caller !== undefined && !(caller['type'] === 'direct' && Object.keys(caller).length === 1);
}

/** The item for an API with no field for its caller. */
export function withoutCaller(item: InputItem): InputItem {
  if (!('caller' in item)) return item;
  const { caller: _caller, ...rest } = item;
  return rest;
}

/** The `caller` field, spelled as the provider or the client sent it. */
export function callerToWire(item: object): { readonly caller?: JsonObject } {
  const caller = callerOf(item);
  return caller === undefined ? {} : { caller };
}
