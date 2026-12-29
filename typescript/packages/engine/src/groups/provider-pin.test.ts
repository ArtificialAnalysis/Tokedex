import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { providerAllowed } from '../contracts/provider-confinement.js';
import {
  PROVIDER_ORDER_HEADER,
  PROVIDER_PIN_HEADER,
  ProviderPinError,
  formatProviderOrder,
  formatProviderPin,
  intersectProviderPins,
  orderByProviders,
  providerOrder,
  providerOrderFromHeader,
  providerPin,
  providerPinFromHeader,
  refuseUnknownProviders,
  requestProviderLayer,
  requestProviderPin,
  sameProviderOrder,
  withoutRequestProviderLayer,
  type ProviderIdListHeader,
} from './provider-pin.js';
import { PROVIDER_ID_LIST_CASES, PROVIDER_ORDER_CASES, type ProviderOrderCase } from './provider-order.fixtures.js';

describe('provider pin header', () => {
  it('reads provider ids separated by commas, trimmed and deduplicated', () => {
    assert.equal(providerPinFromHeader(undefined), undefined);
    assert.equal(providerPinFromHeader(null), undefined);
    assert.deepEqual(providerPinFromHeader('alpha'), ['alpha']);
    assert.deepEqual(providerPinFromHeader(' alpha ,beta-two, alpha'), ['alpha', 'beta-two']);
  });

  it('refuses a present pin that is blank or names anything but provider ids', () => {
    for (const value of ['', ' ', 'alpha,', ',alpha', 'Alpha', 'alpha beta', 'alpha;beta', '9alpha', 'alpha--beta', `a${'b'.repeat(128)}`]) {
      assert.throws(() => providerPinFromHeader(value), (error: unknown) => error instanceof ProviderPinError && error.status === 400 && error.param === 'x-tokedex-provider', value);
    }
    assert.throws(() => providerPinFromHeader(Array.from({ length: 65 }, (_, index) => `p${index}`).join(',')), ProviderPinError);
  });

  it('formats a pin as the header a client sends', () => {
    assert.equal(formatProviderPin(['alpha', 'beta', 'alpha']), 'alpha, beta');
    assert.throws(() => formatProviderPin([]), ProviderPinError);
  });
});

describe('provider pins in more than one place', () => {
  it('narrow to their intersection, and say when they share nothing', () => {
    assert.equal(intersectProviderPins(undefined, undefined), undefined);
    assert.deepEqual(intersectProviderPins(['alpha', 'beta'], undefined), ['alpha', 'beta']);
    assert.deepEqual(intersectProviderPins(['alpha', 'beta'], ['beta', 'gamma']), ['beta']);
    assert.deepEqual(intersectProviderPins(['alpha'], ['beta']), []);
  });
});

describe('the request provider layer', () => {
  it('narrows after every authority layer and comes off again on its own', () => {
    const authority = { source: 'key', providers: ['alpha', 'beta'] };
    const layers = [authority, requestProviderLayer(['beta', 'gamma'])];
    assert.equal(providerAllowed(layers, 'beta'), true);
    assert.equal(providerAllowed(layers, 'alpha'), false);
    assert.equal(providerAllowed(layers, 'gamma'), false);
    assert.deepEqual(requestProviderPin(layers), ['beta', 'gamma']);
    assert.deepEqual(withoutRequestProviderLayer(layers), [authority]);
    assert.equal(withoutRequestProviderLayer([requestProviderLayer(['beta'])]), undefined);
    assert.equal(requestProviderPin([authority]), undefined);
  });
});

describe('provider order header', () => {
  const parsers: Record<ProviderIdListHeader, { readonly header: (value: string) => readonly string[] | undefined; readonly list: (ids: readonly unknown[]) => readonly string[] }> = {
    [PROVIDER_PIN_HEADER]: { header: providerPinFromHeader, list: providerPin },
    [PROVIDER_ORDER_HEADER]: { header: providerOrderFromHeader, list: providerOrder },
  };

  for (const entry of PROVIDER_ID_LIST_CASES) {
    for (const header of entry.headers ?? [PROVIDER_PIN_HEADER, PROVIDER_ORDER_HEADER]) {
      it(`reads the shared provider id list case ${JSON.stringify(entry.name)} under ${header}`, () => {
        const parser = parsers[header];
        const parse = () => 'header' in entry.input ? parser.header(entry.input.header) : parser.list(entry.input.list);
        if ('refused' in entry.expected) {
          assert.throws(parse, (error: unknown) => error instanceof ProviderPinError && error.status === 400 && error.param === header);
          return;
        }
        assert.deepEqual(parse(), entry.expected.ids);
      });
    }
  }

  it('reads provider ids separated by commas, trimmed, keeping the first of each', () => {
    assert.equal(providerOrderFromHeader(undefined), undefined);
    assert.equal(providerOrderFromHeader(null), undefined);
    assert.deepEqual(providerOrderFromHeader(' beta ,\talpha, beta'), ['beta', 'alpha']);
    assert.equal(formatProviderOrder(['beta', 'alpha', 'beta']), 'beta, alpha');
    assert.equal(sameProviderOrder(['beta', 'alpha'], ['beta', 'alpha']), true);
    assert.equal(sameProviderOrder(['beta', 'alpha'], ['alpha', 'beta']), false);
    assert.equal(sameProviderOrder(['beta'], ['beta', 'alpha']), false);
  });

  it('refuses a present order that is blank or names anything but provider ids, naming x-tokedex-provider-order', () => {
    for (const value of ['', ' ', 'alpha,', 'Alpha', 'alpha;beta']) {
      assert.throws(() => providerOrderFromHeader(value), (error: unknown) => error instanceof ProviderPinError && error.param === 'x-tokedex-provider-order', value);
    }
    assert.throws(() => formatProviderOrder([]), (error: unknown) => error instanceof ProviderPinError && error.param === 'x-tokedex-provider-order');
  });
});

describe('a caller order over a base order', () => {
  /** The deployments one call tries, from the helpers each engine composes: refusals, then order, pin and continuation. */
  function effective(entry: ProviderOrderCase): ProviderOrderCase['expected'] {
    const known = new Set(entry.known);
    try {
      refuseUnknownProviders(entry.order ?? undefined, known, PROVIDER_ORDER_HEADER);
      refuseUnknownProviders(entry.pin ?? undefined, known, PROVIDER_PIN_HEADER);
    } catch (error) {
      if (!(error instanceof ProviderPinError)) throw error;
      return { refused: 'unknown-provider', param: error.param };
    }
    const allowed = (providerId: string) => entry.pin === null || entry.pin.includes(providerId);
    const members = entry.continuation === null
      ? orderByProviders(entry.members, entry.order ?? undefined, (member) => member.providerId)
      : entry.members.filter((member) => member.deploymentId === entry.continuation);
    const served = members.filter((member) => allowed(member.providerId));
    if (served.length === 0) return { refused: 'provider-not-served', param: PROVIDER_PIN_HEADER };
    return { deployments: served.map((member) => member.deploymentId) };
  }

  for (const entry of PROVIDER_ORDER_CASES) {
    it(`orders the shared case ${JSON.stringify(entry.name)}`, () => {
      assert.deepEqual(effective(entry), entry.expected);
    });
  }

  it('puts the named providers first in the caller\'s order and keeps the base order for the rest', () => {
    const members = ['a1', 'b1', 'c1', 'a2'].map((id) => ({ id, provider: id[0]! }));
    assert.deepEqual(orderByProviders(members, ['c', 'a'], (member) => member.provider).map((member) => member.id), ['c1', 'a1', 'a2', 'b1']);
    assert.equal(orderByProviders(members, undefined, (member) => member.provider), members);
  });

  it('ignores a named provider the base order lacks and keeps a provider\'s deployments together', () => {
    const members = ['a1', 'b1', 'a2'].map((id) => ({ id, provider: id[0]! }));
    assert.deepEqual(orderByProviders(members, ['z', 'b'], (member) => member.provider).map((member) => member.id), ['b1', 'a1', 'a2']);
  });
});
