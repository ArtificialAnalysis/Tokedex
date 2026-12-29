import assert from 'node:assert/strict';
import { it } from 'vitest';
import { receiptMember, type CompiledServingReceipt } from './receipts.js';

const authority = { tenantId: 'tenant', configurationRevision: 'revision', configurationContentDigest: 'digest' };
const root = { groupId: 'addressed-group', clientDialectId: 'anthropic.messages', publicModelId: 'test/model' };

it('names the member that served, or the member a provider-managed call was sent to', () => {
  const served: CompiledServingReceipt = { authority, root, serving: { groupId: 'serving-group', deploymentId: 'serving-deployment' } };
  const managed: CompiledServingReceipt = { kind: 'provider-managed', authority, root,
    dispatch: { groupId: 'sent-group', deploymentId: 'sent-deployment' }, serving: { provider: 'anthropic', model: 'chosen-model' } };
  assert.deepEqual([served, managed].map(receiptMember).map(({ groupId, deploymentId }) => [groupId, deploymentId]),
    [['serving-group', 'serving-deployment'], ['sent-group', 'sent-deployment']]);
});
