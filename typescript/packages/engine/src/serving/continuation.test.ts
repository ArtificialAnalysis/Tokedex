import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { InputItem } from '@tokedex/core/ir';
import type { CompiledGroupInventory, CompiledModelGroupInventory } from '../host/inventory-types.js';
import type { CompiledServingReceipt } from '../contracts/receipts.js';
import type { StoredResponseContinuation } from '../continuation/response-store.js';
import {
  canonicalResponseHistory,
  canonicalResponseHistoryRecord,
  continuationFor,
  continuationPolicy,
  continuationRoot,
  nativeResponseHandle,
  nativeResponseHandleRecord,
  receiptRootGroup,
  replayableInput,
  storageDefaulted,
  type ContinuationRoot,
} from './continuation.js';
import type { DialectBinding } from './dialect-bindings.js';

const group = (overrides: Partial<CompiledGroupInventory> = {}): CompiledGroupInventory => ({
  configurationRevision: 'sha256:revision', configurationContentDigest: 'sha256:content', tenantId: 'tenant',
  groupId: 'group', clientDialectId: 'fixture.responses',
  publicModelId: 'model', addressable: true, semanticOperationId: 'responses.create', nativeOperationId: 'fixture.create', continuationDomainId: 'fixture.conversation', continuationPolicyId: 'canonical-history', requestContractId: 'fixture.request.v1', enabled: true, listed: true, available: true,
  deploymentIds: ['deployment'],
  projectionContractId: 'projection.fixture', projectionContractVersion: '1.0.0',
  trustedProjectionImplementationId: 'projection.fixture', trustedProjectionImplementationVersion: '1.0.0',
  ...overrides,
});
const modelGroup = { tenantId: 'tenant', configurationRevision: 'sha256:revision', configurationContentDigest: 'sha256:content', publicModelId: 'routed', modelGroupId: 'routed-group' } as CompiledModelGroupInventory;
const binding = (continuation: boolean) => ({ ...(continuation ? { continuation: { kind: 'responses' as const } } : {}) }) as DialectBinding;

const now = () => 1_000;
const receipt = (overrides: { readonly root?: Partial<CompiledServingReceipt['root']>; readonly serving?: Record<string, string> } = {}): CompiledServingReceipt => ({
  authority: { tenantId: 'tenant', configurationRevision: 'sha256:revision', configurationContentDigest: 'sha256:content' },
  root: { groupId: 'group', clientDialectId: 'fixture.responses', publicModelId: 'model', ...overrides.root },
  serving: { groupId: 'serving', deploymentId: 'deployment', ...overrides.serving },
});

describe('continuation root and receipt', () => {
  it('roots a Group at itself and a ModelGroup at its candidates', () => {
    const direct = group();
    assert.deepEqual(continuationRoot({ kind: 'group', group: direct }), {
      tenantId: 'tenant', configurationRevision: 'sha256:revision', configurationContentDigest: 'sha256:content', publicModelId: 'model', groups: [direct],
    });
    const alternate = group({ groupId: 'other-transport' });
    const named = continuationRoot({ kind: 'group', group: direct, alternate });
    assert.equal(receiptRootGroup(named, receipt({ root: { groupId: alternate.groupId } })), alternate);
    assert.equal(receiptRootGroup(named, receipt({ root: { groupId: 'unrelated-group' } })), undefined);
    const candidates = [group({ groupId: 'first' }), group({ groupId: 'second' })];
    const routed = continuationRoot({ kind: 'model-group', modelGroup, candidates });
    assert.equal(routed.modelGroupId, 'routed-group');
    assert.equal(routed.publicModelId, 'routed');
    assert.equal(routed.groups, candidates);
  });

  it('accepts only a receipt for this root, its ModelGroup and a candidate on the same dialect', () => {
    const root = continuationRoot({ kind: 'group', group: group() });
    assert.equal(receiptRootGroup(root, receipt())?.groupId, 'group');
    assert.equal(receiptRootGroup(root, undefined), undefined);
    assert.equal(receiptRootGroup(root, { ...receipt(), authority: { ...receipt().authority, configurationRevision: 'sha256:other' } }), undefined);
    assert.equal(receiptRootGroup(root, receipt({ root: { publicModelId: 'other' } })), undefined);
    assert.equal(receiptRootGroup(root, receipt({ root: { groupId: 'unknown' } })), undefined);
    assert.equal(receiptRootGroup(root, receipt({ root: { clientDialectId: 'fixture.other' } })), undefined);
    assert.equal(receiptRootGroup(root, receipt({ serving: { modelGroupId: 'routed-group' } })), undefined);
    assert.equal(receiptRootGroup(root, receipt({ serving: { groupId: '' } })), undefined);
  });
});

describe('native response handle', () => {
  const root: ContinuationRoot = continuationRoot({ kind: 'group', group: group({ continuationPolicyId: 'preserve-provider-state' }) });
  const record = nativeResponseHandleRecord({
    now, ttlMs: 500, owner: 'owner', root, receipt: receipt(), response: { id: 'resp_public', providerResponseId: 'resp_native' },
  })!;

  it('records the serving deployment and handle, and resumes from it with a pinned receipt', () => {
    assert.equal(record.publicModelGroup, 'group');
    assert.equal(record.originDeploymentId, 'deployment');
    assert.deepEqual(record.history, []);
    assert.equal(record.expiresAt, 1_500);
    assert.deepEqual(record.compiledNativeHandle, {
      tenantId: 'tenant', configurationRevision: 'sha256:revision', configurationContentDigest: 'sha256:content',
      groupId: 'group', servingGroupId: 'serving', deploymentId: 'deployment', nativeResponseId: 'resp_native',
    });
    const resumed = nativeResponseHandle(record, now, 'owner', root, 'resp_public');
    assert.equal(resumed?.nativeResponseId, 'resp_native');
    assert.deepEqual(resumed?.receipt, receipt());
    assert.ok(Object.isFrozen(resumed?.receipt.serving));
  });

  it('refuses a missing, expired, foreign or malformed handle', () => {
    const handle = record.compiledNativeHandle!;
    for (const [label, stored, owner, responseId] of [
      ['missing', undefined, 'owner', 'resp_public'],
      ['other owner', record, 'other', 'resp_public'],
      ['other response', record, 'owner', 'resp_other'],
      ['expired', { ...record, expiresAt: 1_000 }, 'owner', 'resp_public'],
      ['fractional expiry', { ...record, expiresAt: 1_500.5 }, 'owner', 'resp_public'],
      ['other revision', { ...record, compiledNativeHandle: { ...handle, configurationRevision: 'sha256:other' } }, 'owner', 'resp_public'],
      ['other deployment', { ...record, originDeploymentId: 'other' }, 'owner', 'resp_public'],
      ['ModelGroup handle', { ...record, compiledNativeHandle: { ...handle, modelGroupId: 'routed-group' } }, 'owner', 'resp_public'],
      ['empty handle', { ...record, compiledNativeHandle: { ...handle, nativeResponseId: '' } }, 'owner', 'resp_public'],
      ['non-string serving Group', { ...record, compiledNativeHandle: { ...handle, servingGroupId: 7 as unknown as string } }, 'owner', 'resp_public'],
    ] as const) {
      assert.equal(nativeResponseHandle(stored as StoredResponseContinuation | undefined, now, owner, root, responseId), undefined, label);
    }
  });

  it('builds no record without a provider handle or a receipt for this root', () => {
    for (const [label, overrides] of [
      ['no handle', { response: { id: 'resp_public', providerResponseId: null } }],
      ['no response', { response: undefined }],
      ['no receipt', { receipt: undefined }],
      ['foreign receipt', { receipt: receipt({ root: { groupId: 'unknown' } }) }],
    ] as const) {
      assert.equal(nativeResponseHandleRecord({
        now, ttlMs: 500, owner: 'owner', root, receipt: receipt(), response: { id: 'resp_public', providerResponseId: 'resp_native' }, ...overrides,
      }), undefined, label);
    }
  });
});

describe('canonical response history', () => {
  const candidates = [group({ groupId: 'group' }), group({ groupId: 'second' })];
  const root = continuationRoot({ kind: 'model-group', modelGroup, candidates });
  const served = receipt({ root: { publicModelId: 'routed' }, serving: { modelGroupId: 'routed-group' } });
  const input = replayableInput('Hi')!;
  const output: readonly InputItem[] = [{ type: 'message', id: 'message', assistantMessageId: 'assistant', role: 'assistant', content: [{ type: 'output_text', text: 'Hello', annotations: [] }] }];
  const record = canonicalResponseHistoryRecord({ now, ttlMs: 500, owner: 'owner', root, receipt: served, input, response: { id: 'resp_public', output } })!;

  it('records the replayed input and output under the ModelGroup, and replays it with a pinned receipt', () => {
    assert.equal(record.publicModelGroup, 'routed-group');
    assert.deepEqual(record.history, [...input, ...output]);
    assert.equal(record.compiledCanonicalHistory?.continuationDomainId, 'fixture.conversation');
    assert.equal(record.compiledCanonicalHistory?.modelGroupId, 'routed-group');
    const replayed = canonicalResponseHistory(record, now, 'owner', root, 'resp_public');
    assert.deepEqual(replayed?.history, record.history);
    assert.deepEqual(replayed?.receipt, served);
  });

  it('refuses a record outside this root, domain or policy', () => {
    const stored = record.compiledCanonicalHistory!;
    for (const [label, candidate] of [
      ['expired', { ...record, expiresAt: 999 }],
      ['other domain', { ...record, compiledCanonicalHistory: { ...stored, continuationDomainId: 'fixture.other' } }],
      ['other policy', { ...record, compiledCanonicalHistory: { ...stored, continuationPolicyId: 'preserve-provider-state' } }],
      ['direct Group record', { ...record, compiledCanonicalHistory: { ...stored, modelGroupId: undefined } }],
      ['unknown candidate', { ...record, compiledCanonicalHistory: { ...stored, groupId: 'unknown' } }],
    ] as const) {
      assert.equal(canonicalResponseHistory(candidate as StoredResponseContinuation, now, 'owner', root, 'resp_public'), undefined, label);
    }
    assert.equal(canonicalResponseHistoryRecord({ now, ttlMs: 500, owner: 'owner', root, receipt: receipt(), input, response: { id: 'resp_public', output } }), undefined);
  });
});

describe('continuation policy', () => {
  it('admits continuation only on a continuing binding, per Group or for every ModelGroup candidate', () => {
    const native = group({ continuationPolicyId: 'preserve-provider-state' });
    const canonical = group();
    const none = group({ continuationPolicyId: 'none' });
    assert.equal(continuationPolicy(native, binding(true)), 'native');
    assert.equal(continuationPolicy(canonical, binding(true)), 'canonical');
    assert.equal(continuationPolicy(none, binding(true)), undefined);
    assert.equal(continuationPolicy(native, binding(false)), undefined);
    assert.equal(continuationFor({ kind: 'model-group', modelGroup, candidates: [native, canonical] }, binding(true)), 'model-group');
    assert.equal(continuationFor({ kind: 'model-group', modelGroup, candidates: [native, none] }, binding(true)), undefined);
  });

  it('replays text and items, never token ids, and drops only the storage choice', () => {
    assert.deepEqual(replayableInput('Hi'), [{ type: 'message', role: 'user', content: 'Hi' }]);
    const items = [{ type: 'message' as const, role: 'user' as const, content: 'Hi' }];
    assert.equal(replayableInput(items), items);
    assert.equal(replayableInput({ type: 'token_ids', tokenIds: [1] } as never), undefined);
    assert.deepEqual(storageDefaulted({ model: 'model', store: true }), { model: 'model' });
  });
});
