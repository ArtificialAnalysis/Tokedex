import assert from 'node:assert/strict';
import { test } from 'vitest';

import { deploymentOperation, memberSlice, singleWireOperation } from './group-operations.js';

test('a member reads its slice and a deployment its one operation, and each refuses what it cannot name', () => {
  const slice = { operationId: 'chat' };
  const group = { groupId: 'g', deploymentIds: ['a', 'b'], operations: [slice] };
  assert.equal(memberSlice(group, 'b'), slice);
  assert.throws(() => memberSlice(group, 'c'), { message: 'Deployment c is not a member of Deployment Group g' });
  assert.throws(() => singleWireOperation({ groupId: 'g', operations: [slice, slice] }), { message: 'Deployment Group g has 2 wire slices; it is served from exactly one' });
  assert.throws(() => singleWireOperation({ groupId: 'g', operations: [null] }), { message: 'expected a wire slice without deploymentIds' });
  assert.throws(() => singleWireOperation({ groupId: 'g', operations: [[]] }), { message: 'expected a wire slice without deploymentIds' });
  assert.throws(() => singleWireOperation({ groupId: 'g', operations: [{ deploymentIds: ['a'] }] }), { message: 'expected a wire slice without deploymentIds' });
  assert.equal(deploymentOperation({ deploymentId: 'a', operations: [slice] }), slice);
  assert.throws(() => deploymentOperation({ deploymentId: 'a', operations: [] }), { message: 'Deployment a has 0 operations; it serves exactly one' });
  assert.throws(() => deploymentOperation({ deploymentId: 'a', operations: [slice, slice] }), { message: 'Deployment a has 2 operations; it serves exactly one' });
  assert.throws(() => deploymentOperation({ deploymentId: 'a', operations: [null] }), { message: 'expected a deployment operation' });
  assert.throws(() => deploymentOperation({ deploymentId: 'a', operations: [[]] }), { message: 'expected a deployment operation' });
});
