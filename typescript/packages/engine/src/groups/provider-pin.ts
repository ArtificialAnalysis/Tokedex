import { GatewayError } from '../contracts/errors.js';
import type { ProviderConfinementLayer } from '../contracts/provider-confinement.js';

/**
 * The request header that names the providers allowed to serve one request.
 * It shares its name with the response header that names the provider that
 * served, so a caller can send back what it read.
 */
export const PROVIDER_PIN_HEADER = 'x-tokedex-provider';

/** The provider-limit layer source a request's own pin carries. */
export const REQUEST_PROVIDER_SOURCE = 'request';

/**
 * The request header that names, most preferred first, the providers a caller
 * wants tried. It is a preference: it reorders the providers a model's Group
 * would try, and never adds one or raises an error for one that cannot serve.
 */
export const PROVIDER_ORDER_HEADER = 'x-tokedex-provider-order';

/** The headers whose value is a provider id list. */
export type ProviderIdListHeader = typeof PROVIDER_PIN_HEADER | typeof PROVIDER_ORDER_HEADER;

/** A catalogue provider id, as `ProviderIdSchema` admits it. */
const PROVIDER_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const MAX_PROVIDER_ID_LENGTH = 128;
/** More ids than any model has providers is a malformed list, not a wide one. */
const MAX_LISTED_PROVIDERS = 64;
/** HTTP's optional whitespace: the order header trims nothing else around an id. */
const OPTIONAL_WHITESPACE = /^[ \t]+|[ \t]+$/gu;

/**
 * A pin or an order that is not a list of provider ids, or names one that is
 * no provider, refused before routing: a `BadRequest` like any other malformed
 * request. `param` names the header that carried it.
 */
export class ProviderPinError extends GatewayError {
  readonly param: ProviderIdListHeader;

  constructor(message: string, param: ProviderIdListHeader = PROVIDER_PIN_HEADER) {
    super('BadRequest', message);
    this.name = 'ProviderPinError';
    this.param = param;
  }
}

/** Whether a string is shaped like a catalogue provider id. */
export function isProviderId(value: string): boolean {
  return value.length <= MAX_PROVIDER_ID_LENGTH && PROVIDER_ID.test(value);
}

/** The provider ids a list names, deduplicated in first-seen order; the limit counts ids as written. */
function providerIds(ids: readonly unknown[], header: ProviderIdListHeader): readonly string[] {
  if (ids.length === 0) throw new ProviderPinError(`${header} must name at least one provider`, header);
  if (ids.length > MAX_LISTED_PROVIDERS) throw new ProviderPinError(`${header} names more than ${MAX_LISTED_PROVIDERS} providers`, header);
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id !== 'string' || !isProviderId(id)) {
      throw new ProviderPinError(`${header} must be provider ids separated by commas, such as fireworks or fireworks, deepinfra`, header);
    }
    seen.add(id);
  }
  return Object.freeze([...seen]);
}

/**
 * The provider ids a pin names, deduplicated in first-seen order. Order
 * carries no preference: the model's own routing orders the providers a pin
 * allows.
 */
export function providerPin(ids: readonly unknown[]): readonly string[] {
  return providerIds(ids, PROVIDER_PIN_HEADER);
}

/**
 * Parse the request header: provider ids separated by commas, with optional
 * whitespace around each. An absent header is no pin; a present one that is
 * blank or names anything but provider ids is refused rather than ignored, so
 * a pin never silently becomes an unpinned request.
 */
export function providerPinFromHeader(value: string | null | undefined): readonly string[] | undefined {
  if (value === null || value === undefined) return undefined;
  return providerPin(value.split(',').map((id) => id.trim()));
}

/** The header value for a pin. */
export function formatProviderPin(providers: readonly string[]): string {
  return providerPin(providers).join(', ');
}

/**
 * The providers a caller's order names, most preferred first, deduplicated
 * keeping each id's first position. List items are taken as given.
 */
export function providerOrder(ids: readonly unknown[]): readonly string[] {
  return providerIds(ids, PROVIDER_ORDER_HEADER);
}

/**
 * Parse the order header: provider ids separated by commas, with spaces and
 * tabs around each. An absent header is no order; a present one that is blank
 * or names anything but provider ids is refused rather than ignored.
 */
export function providerOrderFromHeader(value: string | null | undefined): readonly string[] | undefined {
  if (value === null || value === undefined) return undefined;
  return providerOrder(value.split(',').map((id) => id.replace(OPTIONAL_WHITESPACE, '')));
}

/** The header value for an order. */
export function formatProviderOrder(providers: readonly string[]): string {
  return providerOrder(providers).join(', ');
}

/** Whether two parsed orders name the same providers in the same order. */
export function sameProviderOrder(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => right[index] === id);
}

/**
 * Items stably sorted by the position of their provider in a caller's order.
 * Every item of a named provider takes that provider's rank and keeps its
 * place among them; items of providers the order does not name follow, in
 * their own order. No order leaves the items as they are.
 */
export function orderByProviders<T>(items: readonly T[], order: readonly string[] | undefined, providerOf: (item: T) => string): readonly T[] {
  if (order === undefined || order.length === 0) return items;
  const rank = (item: T): number => {
    const index = order.indexOf(providerOf(item));
    return index === -1 ? order.length : index;
  };
  return items
    .map((item, index) => ({ item, index, rank: rank(item) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map(({ item }) => item);
}

/**
 * Refuse a list naming an id that is no provider here, under the header that
 * carried it. An id of a provider here that does not serve the call is not
 * refused: a pin then narrows to nothing, an order passes it over.
 */
export function refuseUnknownProviders(ids: readonly string[] | undefined, known: ReadonlySet<string>, header: ProviderIdListHeader): void {
  const unknown = ids?.filter((providerId) => !known.has(providerId)) ?? [];
  if (unknown.length > 0) {
    throw new ProviderPinError(`${header} names ${unknown.join(', ')}, which ${unknown.length === 1 ? 'is not a provider' : 'are not providers'} here`, header);
  }
}

/**
 * The pin a call carries when it names one in more than one place, such as an
 * SDK option and a header: each narrows, so the pin is their intersection.
 * Undefined when no place names one; an empty result means the places share
 * no provider, which a caller refuses before sending anything.
 */
export function intersectProviderPins(...pins: readonly (readonly string[] | undefined)[]): readonly string[] | undefined {
  let result: readonly string[] | undefined;
  for (const pin of pins) {
    if (pin === undefined) continue;
    result = result === undefined ? pin : result.filter((id) => pin.includes(id));
  }
  return result === undefined ? undefined : Object.freeze([...result]);
}

/** The provider-limit layer a request's pin adds after every authority's own. */
export function requestProviderLayer(providers: readonly string[]): ProviderConfinementLayer {
  return Object.freeze({ source: REQUEST_PROVIDER_SOURCE, providers: providerPin(providers) });
}

/** The providers a call's own pin allows, when it carries one. */
export function requestProviderPin(layers: readonly ProviderConfinementLayer[] | undefined): readonly string[] | undefined {
  return layers?.find((layer) => layer.source === REQUEST_PROVIDER_SOURCE)?.providers;
}

/** The layers every authority but the request imposed. */
export function withoutRequestProviderLayer(layers: readonly ProviderConfinementLayer[] | undefined): readonly ProviderConfinementLayer[] | undefined {
  if (layers === undefined) return undefined;
  const kept = layers.filter((layer) => layer.source !== REQUEST_PROVIDER_SOURCE);
  return kept.length === 0 ? undefined : Object.freeze(kept);
}
