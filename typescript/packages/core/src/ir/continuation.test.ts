import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  continuableTerminalResult,
  createInMemoryContinuationLeaseStore,
  openContinuationFromResponse,
  openContinuationFromResult,
  type CanonicalResponse,
  type ModelInvocationResult,
  type ProviderContinuationLease,
} from './index.js';

function lease(overrides: Partial<ProviderContinuationLease> = {}): ProviderContinuationLease {
  return {
    schemaVersion: 1,
    leaseId: 'lease_1',
    ownerKey: 'owner-a',
    publicModelGroup: 'aa/fast',
    target: {
      originDeploymentId: 'anthropic-a',
      providerProfileId: 'anthropic:test',
      provider: 'anthropic',
      continuationDomain: 'anthropic-a',
      model: 'claude-test',
    },
    reason: 'client_tool_calls',
    keys: [{ type: 'tool_call', callId: 'call_1' }],
    createdAt: 100,
    expiresAt: 200,
    ...overrides,
  };
}

describe('provider continuation leases', () => {
  it('retains a fixed 24-hour signed-tool lease across a permission pause without refreshing expiry', async () => {
    const createdAt = 1_000;
    let now = createdAt;
    const expiresAt = createdAt + 24 * 60 * 60_000;
    const store = createInMemoryContinuationLeaseStore({ now: () => now });
    const signed = lease({
      createdAt, expiresAt,
      replayItems: [{
        type: 'function_call', callId: 'call_1', name: 'inspect', arguments: '{"path":"sample.txt"}',
        providerState: [{ type: 'google.thought_signature', signature: 'c2lnbmVk', encoding: 'base64' }],
      }],
    });
    await store.put(signed);
    const lookup = { ownerKey: signed.ownerKey, publicModelGroup: signed.publicModelGroup, keys: signed.keys };
    now = createdAt + 6 * 60_000;
    assert.deepEqual(await store.resolve(lookup), [signed]);
    now = expiresAt - 1;
    assert.deepEqual(await store.resolve(lookup), [signed]);
    now = expiresAt;
    assert.deepEqual(await store.resolve(lookup), []);
  });




  it('recognizes client calls and provider pauses without storing response content', () => {
    const tool = openContinuationFromResponse({
      id: 'resp', object: 'response', provider: 'anthropic', model: 'claude', createdAt: 1,
      status: 'completed', termination: { reason: 'tool_calls' },
      output: [{ type: 'function_call', id: 'item', assistantMessageId: 'am', callId: 'call_1', callIdSource: 'provider', name: 'f', arguments: '{}' }],
    }, 'anthropic');
    assert.deepEqual(tool, { reason: 'client_tool_calls', keys: [{ type: 'tool_call', callId: 'call_1' }] });
    const signedTool = openContinuationFromResponse({
      id: 'resp', object: 'response', provider: 'google', model: 'gemini', createdAt: 1,
      status: 'completed', termination: { reason: 'tool_calls' },
      output: [{
        type: 'function_call', id: 'item', assistantMessageId: 'am', callId: 'call_1',
        callIdSource: 'provider', name: 'f', arguments: '{}',
        providerState: [{ type: 'google.thought_signature', signature: 'signed', encoding: 'base64' }],
      }],
    }, 'google');
    assert.deepEqual(signedTool, {
      reason: 'client_tool_calls',
      keys: [{ type: 'tool_call', callId: 'call_1' }],
      replayItems: [{
        type: 'function_call', callId: 'call_1', name: 'f', arguments: '{}',
        providerState: [{ type: 'google.thought_signature', signature: 'signed', encoding: 'base64' }],
      }],
    });
    const pause = openContinuationFromResponse({
      id: 'resp', providerResponseId: 'native-handle', object: 'response', provider: 'anthropic', model: 'claude', createdAt: 1,
      status: 'completed', termination: { reason: 'pause' }, output: [],
    }, 'anthropic');
    assert.deepEqual(pause, {
      reason: 'provider_pause',
      keys: [{ type: 'provider_handle', provider: 'anthropic', handle: 'native-handle' }],
    });
  });
  it('continues a turn truncated at max output tokens but not a failed or filtered one', () => {
    const truncated = (overrides: Partial<CanonicalResponse> = {}): CanonicalResponse => ({
      id: 'resp', object: 'response', provider: 'google', model: 'gemini', createdAt: 1,
      status: 'incomplete', termination: { reason: 'length', nativeReason: 'MAX_TOKENS' },
      output: [{ type: 'function_call', id: 'item', assistantMessageId: 'am', callId: 'call_1', callIdSource: 'provider', name: 'f', arguments: '{}' }],
      ...overrides,
    });
    const asResult = (response: CanonicalResponse): ModelInvocationResult => ({
      responses: [response], coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
    });
    assert.equal(continuableTerminalResult(asResult(truncated())), true);
    assert.deepEqual(openContinuationFromResult(asResult(truncated()), 'google'), {
      reason: 'client_tool_calls', keys: [{ type: 'tool_call', callId: 'call_1' }],
    });
    const filtered = truncated({ termination: { reason: 'content_filter' } });
    assert.equal(continuableTerminalResult(asResult(filtered)), false);
    assert.equal(openContinuationFromResult(asResult(filtered), 'google'), undefined);
    const failed = truncated({ status: 'failed', termination: { reason: 'error' } });
    assert.equal(continuableTerminalResult(asResult(failed)), false);
    assert.equal(openContinuationFromResult(asResult(failed), 'google'), undefined);
    assert.equal(continuableTerminalResult({ responses: [], coordinates: [] }), false);
  });
});
