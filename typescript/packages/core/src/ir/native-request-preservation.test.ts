import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { CanonicalResponseRequest } from './request.js';
import {
  assertNativeRequestPreservationPermit,
  issueNativeRequestPreservationMarker,
  issueNativeRequestPreservationPermit,
  revokeNativeRequestPreservationPermit,
} from './native-request-preservation.js';

const association = {
  clientDialectId: 'anthropic.messages',
  requestContractId: 'anthropic.messages.v2',
};

function request(): CanonicalResponseRequest {
  return { model: 'claude-test', input: [] };
}

describe('native request preservation permit', () => {
  it('binds one live permit to its final request identity and model, then revokes it', () => {
    const admitted = request();
    issueNativeRequestPreservationMarker(admitted, { association, publicModel: admitted.model });
    const permit = issueNativeRequestPreservationPermit(admitted, association);

    assert.doesNotThrow(() => assertNativeRequestPreservationPermit(admitted, permit, association));
    const copied = { ...admitted };
    assert.throws(() => assertNativeRequestPreservationPermit(copied, permit, association));
    (admitted as { model: string }).model = 'another-model';
    assert.throws(() => assertNativeRequestPreservationPermit(admitted, permit, association));
    (admitted as { model: string }).model = 'claude-test';
    assert.doesNotThrow(() => assertNativeRequestPreservationPermit(admitted, permit, association));

    revokeNativeRequestPreservationPermit(permit);
    assert.throws(() => assertNativeRequestPreservationPermit(admitted, permit, association));
  });
});
