import type { CanonicalResponseRequest, InputItem } from '@tokedex/core/ir';
import type { CompiledGroupRoute } from '../host/inventory-types.js';
import type { CompiledServingReceipt } from '../contracts/receipts.js';
import type { StoredResponseContinuation } from '../continuation/response-store.js';
import type { DialectBinding } from './dialect-bindings.js';
import type { CompiledRouteTarget } from './target.js';

// Responses continuation as every host serves it. These functions decide and
// build; they never throw a refusal or touch a store. Where a host refuses,
// they return `undefined` and the host answers in its own public error.

/**
 * The address a stored continuation belongs to. A ModelGroup record names
 * the candidate that served it and the ModelGroup it was addressed through;
 * the Engine's membership check then pins that candidate.
 */
export interface ContinuationRoot {
  readonly tenantId: string;
  readonly configurationRevision: string;
  readonly configurationContentDigest: string;
  readonly publicModelId: string;
  readonly modelGroupId?: string;
  readonly groups: readonly CompiledGroupRoute[];
}

export type ContinuationPolicy = 'native' | 'canonical';

export function continuationRoot(target: CompiledRouteTarget): ContinuationRoot {
  if (target.kind === 'group') {
    const { group } = target;
    return {
      tenantId: group.tenantId, configurationRevision: group.configurationRevision, configurationContentDigest: group.configurationContentDigest,
      publicModelId: group.publicModelId, groups: target.alternate === undefined ? [group] : [group, target.alternate],
    };
  }
  const { modelGroup } = target;
  return {
    tenantId: modelGroup.tenantId, configurationRevision: modelGroup.configurationRevision, configurationContentDigest: modelGroup.configurationContentDigest,
    publicModelId: modelGroup.publicModelId, modelGroupId: modelGroup.modelGroupId, groups: target.candidates,
  };
}

function continuationReceipt(
  root: ContinuationRoot,
  group: CompiledGroupRoute,
  stored: {
    readonly tenantId: string; readonly configurationRevision: string; readonly configurationContentDigest: string;
    readonly servingGroupId: string; readonly deploymentId: string;
  },
  credentialAffinity?: string,
): CompiledServingReceipt {
  return Object.freeze({
    authority: Object.freeze({
      tenantId: stored.tenantId,
      configurationRevision: stored.configurationRevision,
      configurationContentDigest: stored.configurationContentDigest,
    }),
    root: Object.freeze({
      groupId: group.groupId,
      clientDialectId: group.clientDialectId,
      publicModelId: root.publicModelId,
    }),
    serving: Object.freeze({
      ...(root.modelGroupId === undefined ? {} : { modelGroupId: root.modelGroupId }),
      groupId: stored.servingGroupId,
      deploymentId: stored.deploymentId,
      ...(credentialAffinity === undefined ? {} : { credentialAffinity }),
    }),
  });
}

/** The root candidate a receipt names, when it belongs to this continuation root. */
export function receiptRootGroup(root: ContinuationRoot, receipt: CompiledServingReceipt | undefined): CompiledGroupRoute | undefined {
  if (
    receipt === undefined
    || receipt.kind === 'provider-managed'
    || receipt.authority.tenantId !== root.tenantId
    || receipt.authority.configurationRevision !== root.configurationRevision
    || receipt.authority.configurationContentDigest !== root.configurationContentDigest
    || receipt.root.publicModelId !== root.publicModelId
    || receipt.serving.modelGroupId !== root.modelGroupId
    || receipt.serving.groupId.length === 0
  ) return undefined;
  const group = root.groups.find((candidate) => candidate.groupId === receipt.root.groupId);
  return group !== undefined
    && receipt.root.clientDialectId === group.clientDialectId
    ? group : undefined;
}

/**
 * The provider handle a stored native turn resumes from, with the receipt
 * that pins its serving deployment. Undefined when the record is missing,
 * expired, another owner's, or outside this root's authority.
 */
export function nativeResponseHandle(
  record: StoredResponseContinuation | undefined,
  now: () => number,
  owner: string,
  root: ContinuationRoot,
  responseId: string,
): { readonly nativeResponseId: string; readonly receipt: CompiledServingReceipt } | undefined {
  const handle = record?.compiledNativeHandle;
  const group = handle === undefined ? undefined : root.groups.find((candidate) => candidate.groupId === handle.groupId);
  if (
    record === undefined
    || handle === undefined
    || group === undefined
    || record.responseId !== responseId
    || record.ownerKey !== owner
    || !Number.isSafeInteger(record.expiresAt)
    || record.expiresAt <= now()
    || typeof handle.nativeResponseId !== 'string'
    || handle.nativeResponseId.length === 0
    || handle.tenantId !== root.tenantId
    || handle.configurationRevision !== root.configurationRevision
    || handle.configurationContentDigest !== root.configurationContentDigest
    || handle.modelGroupId !== root.modelGroupId
    || typeof handle.servingGroupId !== 'string'
    || handle.servingGroupId.length === 0
    || record.originDeploymentId !== handle.deploymentId
  ) return undefined;
  return Object.freeze({ nativeResponseId: handle.nativeResponseId, receipt: continuationReceipt(root, group, handle, record.credentialAffinity) });
}

/**
 * The canonical history a stored turn replays, with the receipt that pins its
 * serving deployment. Undefined when the record is missing, expired, another
 * owner's, or outside this root's authority or continuation domain.
 */
export function canonicalResponseHistory(
  record: StoredResponseContinuation | undefined,
  now: () => number,
  owner: string,
  root: ContinuationRoot,
  responseId: string,
  paired?: ContinuationRoot,
): { readonly history: readonly InputItem[]; readonly receipt: CompiledServingReceipt } | undefined {
  const stored = record?.compiledCanonicalHistory;
  // Verify the original record against the exact sibling configuration. Only
  // rebind the receipt for the same Group and deployment within this declaration.
  if (paired && stored && stored.configurationContentDigest !== root.configurationContentDigest
    && paired.tenantId === root.tenantId && paired.publicModelId === root.publicModelId && paired.modelGroupId === root.modelGroupId) {
    const prior = canonicalResponseHistory(record, now, owner, paired, responseId);
    const destination = root.groups.find((candidate) => candidate.groupId === stored.groupId);
    if (!prior || !destination || destination.continuationPolicyId !== 'canonical-history'
      || destination.clientDialectId !== prior.receipt.root.clientDialectId || !destination.deploymentIds.includes(stored.deploymentId)) return undefined;
    return { history: prior.history, receipt: continuationReceipt(root, destination, {
      ...stored, configurationRevision: root.configurationRevision, configurationContentDigest: root.configurationContentDigest,
    }, record?.credentialAffinity) };
  }
  const group = stored === undefined ? undefined : root.groups.find((candidate) => candidate.groupId === stored.groupId);
  if (record === undefined || stored === undefined || group === undefined || record.responseId !== responseId || record.ownerKey !== owner
    || record.expiresAt <= now() || stored.tenantId !== root.tenantId
    || stored.configurationRevision !== root.configurationRevision || stored.configurationContentDigest !== root.configurationContentDigest
    || stored.modelGroupId !== root.modelGroupId || stored.continuationDomainId !== group.continuationDomainId
    || stored.continuationPolicyId !== 'canonical-history' || record.originDeploymentId !== stored.deploymentId) {
    return undefined;
  }
  return Object.freeze({ history: record.history, receipt: continuationReceipt(root, group, stored, record.credentialAffinity) });
}

interface ContinuationRecordInput {
  readonly now: () => number;
  readonly ttlMs: number;
  readonly owner: string;
  readonly root: ContinuationRoot;
  readonly receipt: CompiledServingReceipt | undefined;
}

/**
 * The record that lets a served native turn be resumed. Undefined when the
 * receipt names no deployment of this root or the provider returned no handle.
 */
export function nativeResponseHandleRecord(input: ContinuationRecordInput & {
  readonly response: { readonly id: string; readonly providerResponseId?: string | null } | undefined;
}): StoredResponseContinuation | undefined {
  const { root, receipt, response } = input;
  const nativeResponseId = response?.providerResponseId;
  const group = receiptRootGroup(root, receipt);
  if (
    group === undefined
    || receipt === undefined
    || receipt.kind === 'provider-managed'
    || nativeResponseId === undefined
    || nativeResponseId === null
    || nativeResponseId.length === 0
    || response === undefined
  ) return undefined;
  const createdAt = input.now();
  return {
    schemaVersion: 1,
    responseId: response.id,
    ownerKey: input.owner,
    publicModelGroup: root.modelGroupId ?? group.groupId,
    originDeploymentId: receipt.serving.deploymentId,
    ...(receipt.serving.credentialAffinity === undefined ? {} : { credentialAffinity: receipt.serving.credentialAffinity }),
    // Native handle continuation deliberately stores no reconstructed history
    // or generic provider state. The upstream receives only its scoped handle.
    history: [],
    createdAt,
    expiresAt: createdAt + input.ttlMs,
    compiledNativeHandle: {
      tenantId: root.tenantId,
      configurationRevision: root.configurationRevision,
      configurationContentDigest: root.configurationContentDigest,
      groupId: group.groupId,
      servingGroupId: receipt.serving.groupId,
      deploymentId: receipt.serving.deploymentId,
      nativeResponseId,
      ...(root.modelGroupId === undefined ? {} : { modelGroupId: root.modelGroupId }),
    },
  };
}

/**
 * The record that lets a served canonical turn be replayed: the request's
 * replayable input followed by the response's output. Undefined when the
 * receipt names no deployment of this root or there is no response.
 */
export function canonicalResponseHistoryRecord(input: ContinuationRecordInput & {
  readonly input: readonly InputItem[];
  readonly response: { readonly id: string; readonly output: readonly InputItem[] } | undefined;
}): StoredResponseContinuation | undefined {
  const { root, receipt, response } = input;
  const group = receiptRootGroup(root, receipt);
  if (response === undefined || receipt === undefined || receipt.kind === 'provider-managed' || group === undefined) return undefined;
  const createdAt = input.now();
  return {
    schemaVersion: 1, responseId: response.id, ownerKey: input.owner, publicModelGroup: root.modelGroupId ?? group.groupId,
    originDeploymentId: receipt.serving.deploymentId, history: [...input.input, ...response.output], createdAt, expiresAt: createdAt + input.ttlMs,
    ...(receipt.serving.credentialAffinity === undefined ? {} : { credentialAffinity: receipt.serving.credentialAffinity }),
    compiledCanonicalHistory: {
      tenantId: root.tenantId, configurationRevision: root.configurationRevision, configurationContentDigest: root.configurationContentDigest,
      groupId: group.groupId, servingGroupId: receipt.serving.groupId, deploymentId: receipt.serving.deploymentId,
      continuationDomainId: group.continuationDomainId, continuationPolicyId: 'canonical-history',
      ...(root.modelGroupId === undefined ? {} : { modelGroupId: root.modelGroupId }),
    },
  };
}

/** How a Group's turns continue on this binding, if the binding admits continuation at all. */
export function continuationPolicy(group: Pick<CompiledGroupRoute, 'continuationPolicyId'>, binding: DialectBinding): ContinuationPolicy | undefined {
  if (binding.continuation?.kind !== 'responses') return undefined;
  if (group.continuationPolicyId === 'preserve-provider-state') return 'native';
  if (group.continuationPolicyId === 'canonical-history') return 'canonical';
  return undefined;
}

// A ModelGroup's candidates may continue differently, so the serving
// candidate decides how its turn is stored, and a stored turn how it resumes.
export function continuationFor(target: CompiledRouteTarget, binding: DialectBinding): ContinuationPolicy | 'model-group' | undefined {
  if (target.kind === 'group') return continuationPolicy(target.group, binding);
  return target.candidates.every((candidate) => continuationPolicy(candidate, binding) !== undefined) ? 'model-group' : undefined;
}

/** The request without its storage choice, as a target that admits no storage control receives it. */
export function storageDefaulted<T extends { readonly store?: unknown }>(request: T): T {
  const { store: _store, ...defaulted } = request;
  return defaulted as T;
}

/** The input as history items, or undefined for input that cannot be replayed. */
export function replayableInput(input: CanonicalResponseRequest['input']): readonly InputItem[] | undefined {
  if (typeof input === 'string') return Object.freeze([{ type: 'message', role: 'user', content: input }]);
  if (Array.isArray(input)) return input;
  return undefined;
}
