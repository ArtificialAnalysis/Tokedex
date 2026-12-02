import assert from 'node:assert/strict';
import { test } from 'vitest';

import { admitsOperatorHop, inboundHops, MAX_OPERATOR_HOPS, OPERATOR_HOP_HEADER } from './hops.js';


test('a request that has crossed too many gateways may not reach an operator model', () => {
  const hops = (value?: string) => inboundHops(new Headers(value === undefined ? {} : { [OPERATOR_HOP_HEADER]: value }));
  assert.equal(hops(), 0);
  assert.equal(hops('2'), 2);
  assert.equal(admitsOperatorHop(hops('2')), true);
  assert.equal(admitsOperatorHop(hops(String(MAX_OPERATOR_HOPS))), false);
  for (const malformed of ['-1', 'x', '1.5', '9999', '']) assert.equal(admitsOperatorHop(hops(malformed)), false, malformed);
});
