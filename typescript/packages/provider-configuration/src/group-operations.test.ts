import assert from 'node:assert/strict';
import { test } from 'vitest';

import { deploymentOperation, memberSlice, singleWireOperation } from './group-operations.js';

test('a member reads its slice and a deployment its one operation, and each refuses what it cannot name', () => {
  const slice = { operationId: 'chat', providerDialectId: 'chat' };
  const messages = { operationId: 'chat', providerDialectId: 'messages' };
  const member = (deploymentId: string, providerDialectId: string) => ({ deploymentId, operations: [{ providerDialectId }] });
  const group = { groupId: 'g', deploymentIds: ['a', 'b'], operations: [slice, messages] };
  assert.equal(memberSlice(group, member('a', 'chat')), slice);
  assert.equal(memberSlice(group, member('b', 'messages')), messages);
  assert.throws(() => memberSlice(group, member('c', 'chat')), { message: 'Deployment c is not a member of Deployment Group g' });
  assert.throws(() => memberSlice(group, member('b', 'google')), { message: 'Deployment Group g has 0 wire slices for google; each member is served from exactly one' });
  assert.throws(() => memberSlice({ ...group, operations: [slice, slice] }, member('a', 'chat')), { message: 'Deployment Group g has 2 wire slices for chat; each member is served from exactly one' });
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
