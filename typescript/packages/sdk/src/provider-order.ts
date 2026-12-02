import { PROVIDER_ORDER_HEADER, ProviderPinError, providerOrder, providerOrderFromHeader, sameProviderOrder } from '@tokedex/engine';

/** A typed order, refused locally when it is not a list of provider ids. */
function typedOrder(order: readonly string[], name: string): readonly string[] {
  if (!Array.isArray(order)) throw new TypeError(`${name} must be a list of provider ids`);
  try {
    return providerOrder(order);
  } catch (error) {
    if (error instanceof ProviderPinError) throw new TypeError(`${name} must be provider ids, such as ['fireworks', 'deepinfra']: ${error.message}`);
    throw error;
  }
}

/**
 * The order a call carries: its `providerOrder` option, its
 * `x-tokedex-provider-order` header, or both, which must name the same
 * providers in the same order. Unlike a pin, two orders cannot be combined, so
 * two that differ are refused here, before anything is sent. A header alone is
 * read as a gateway reads it.
 */
export function callProviderOrder(option: readonly string[] | undefined, header: string | null | undefined): readonly string[] | undefined {
  if (option === undefined) return header === null || header === undefined ? undefined : providerOrderFromHeader(header);
  const typed = typedOrder(option, 'providerOrder');
  if (header === null || header === undefined) return typed;
  let sent: readonly string[];
  try {
    sent = providerOrderFromHeader(header)!;
  } catch (error) {
    if (error instanceof ProviderPinError) throw new TypeError(error.message);
    throw error;
  }
  if (!sameProviderOrder(typed, sent)) throw new TypeError(`providerOrder and ${PROVIDER_ORDER_HEADER} name different orders`);
  return typed;
}

/**
 * Whether a value is a plain object, from a literal or `Object.create(null)`,
 * in any realm. A Map's entries are not its own properties, so reading one as
 * a record would find none and drop the config without a word; an array or a
 * class instance is not the documented record either.
 */
function plainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/**
 * A Router's `providerOrder`: the order each named model's calls carry when
 * the call names none of its own. Refused when the Router is built if it is
 * not a plain object of non-empty provider id lists.
 */
export function routerProviderOrder(config: Readonly<Record<string, readonly string[]>> | undefined): ReadonlyMap<string, readonly string[]> {
  if (config === undefined) return new Map();
  if (!plainObject(config)) throw new TypeError('providerOrder must be a plain object whose keys are model ids and whose values are lists of provider ids');
  return new Map(Object.entries(config).map(([model, order]) => {
    if (model.trim() === '') throw new TypeError('providerOrder must name each model by its id');
    return [model, typedOrder(order, `providerOrder for ${model}`)];
  }));
}
