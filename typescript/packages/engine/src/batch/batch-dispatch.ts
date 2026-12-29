import type { CompiledBatchContext, CompiledBatchDispatch, CompiledPublicAddress } from '../host/execution-context.js';
import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import { providerAllowed } from '../contracts/provider-confinement.js';
import { orderByProviders, requestProviderPin } from '../groups/provider-pin.js';
import { providerFileUrlOwner } from '@tokedex/codecs/internal/input-modalities';
import { requestAuthorization } from '@tokedex/core/provider-utils';
import type { CompiledDeployment, CompiledOperationContract } from '@tokedex/provider-configuration';
import { type CompiledBindingIdentity, resolveCompiledEndpoint } from '../bindings/compiled-bindings.js';
import { providerFileIdentity, providerFileSender, requireProviderFileAccount, type CompiledProviderFileAccount } from '../files/provider-file-account.js';
import {
  nativeBatchBinding,
  nativeBatchConnection,
  nativeBatchDriver,
  nativeBatchOrigin,
  requestsBatchSearch,
  snapshotBatchItems,
  type CompiledBatchJob,
  type CompiledBatchLocator,
  type CompiledBatchSubmission,
} from './native-batch.js';
import type { NativeBatchLifecycle, NativeBatchOperation } from './native-batch-wire.js';
import { CompiledProviderExcludedError, CompiledProviderConfinementError, CompiledGroupError, unsupportedRequestError } from '../groups/compiled-group-errors.js';
import type { CompiledEnginePorts } from '../host/engine-ports.js';
import type { PinServability } from '../routing/pin-servability.js';
import { excludesProvider, withoutRequestPin, assertProviderConfinement } from '../groups/provider-limits.js';
import { snapshotCallCredentials } from '../credentials/call-context.js';
import { CompiledPublicGroup, compiledModelGroupCandidates, approvalOf, rankedCandidates } from '../groups/approved-groups.js';
import { memberProvider, type MemberEligibility } from '../admission/member-eligibility.js';
import type { GroupDirectory } from '../loading/group-directory.js';
import type { KeySelection } from '../credentials/key-selection.js';
import type { TransportSelection } from '../routing/transport-selection.js';
import { fileReferenceAccount, GEMINI_FILE_STORE_DIALECT } from '../affinity/file-affinity.js';
import { modelGroupProviderContext } from '../groups/model-group-scope.js';

export function observeBatchDispatch(context: CompiledBatchContext | undefined, identity: CompiledBatchDispatch): void {
  try { context?.onBatchDispatch?.(Object.freeze(identity)); } catch { /* observation never changes execution */ }
}

type BatchPorts = Pick<CompiledEnginePorts, 'authentication' | 'fetchImpl' | 'nativeBatch' | 'slotResolver'>;

/** Native Batch jobs and the file account they read from: which deployment takes one, and reopening it there. */
export class BatchDispatch {
  readonly #directory: GroupDirectory;
  readonly #keys: KeySelection;
  readonly #eligibility: MemberEligibility;
  readonly #transports: TransportSelection;
  readonly #pins: PinServability;
  readonly #ports: BatchPorts;

  constructor(directory: GroupDirectory, keys: KeySelection, eligibility: MemberEligibility, transports: TransportSelection, pins: PinServability, ports: BatchPorts) {
    this.#directory = directory;
    this.#keys = keys;
    this.#eligibility = eligibility;
    this.#transports = transports;
    this.#pins = pins;
    this.#ports = ports;
  }

  async submitBatch(
    address: CompiledPublicAddress,
    submission: CompiledBatchSubmission,
    context?: CompiledBatchContext,
  ): Promise<CompiledBatchJob> {
    const { tenantId, clientDialectId, publicModelId } = address;
    const publicAddress = Object.freeze({ tenantId, clientDialectId, publicModelId });
    const format = submission.operation;
    const items = snapshotBatchItems(format, submission.items);
    if (items.some(requestsBatchSearch)) throw unsupportedRequestError('Native Batch cannot preserve hosted web search', 'web-search-unsupported');
    const pinnedTarget = requestProviderPin(context?.providerConfinement) === undefined && context?.providerOrder === undefined ? undefined : this.#directory.target(publicAddress);
    if (pinnedTarget !== undefined) this.#pins.assertPinServable(pinnedTarget, snapshotCallCredentials(context));
    const first = this.#batchCandidates(publicAddress, format, context).next();
    if (first.done === true) {
      if (first.value.excluded) throw new CompiledProviderExcludedError();
      throw unsupportedRequestError('no available deployment supports Native Batch for this request format');
    }
    const { driver, identity, operation, origin, headers, pooled, authorizer } = first.value;
    // A job belongs to the key that submitted it, and a locator names no key yet.
    if (pooled) throw unsupportedRequestError('Native Batch cannot choose among the provider keys of a pooled deployment');
    const { deploymentId, upstreamModelId } = identity.deployment;
    const binding = await nativeBatchBinding(identity.deployment, operation, origin, headers, this.#ports.nativeBatch);
    const requests = format === 'generateContent' ? items : items.map(({ customId, body }) => ({ customId, body: { ...body, model: upstreamModelId } }));
    const resolved = authorizer();
    const authorize = context?.providerFileAccount === undefined ? resolved : requireProviderFileAccount(resolved, context.providerFileAccount);
    const http = nativeBatchConnection(format, origin, headers, authorize, this.#ports.fetchImpl ?? fetch);
    observeBatchDispatch(context, { publicModelId, deploymentId, providerId: identity.deployment.providerId, operation: format });
    // Submission can create a paid job even if its response is lost.
    const job = await driver.submit(http, requests, context?.signal);
    const locator = Object.freeze({ address: publicAddress, operation: format, deploymentId, upstreamId: job.id, binding });
    return Object.freeze({ ...job, deploymentId, locator });
  }

  async reopenBatch(locator: CompiledBatchLocator, context?: CompiledBatchContext): Promise<NativeBatchLifecycle> {
    const { address, operation: format, deploymentId, upstreamId, binding } = locator;
    // A job already submitted stays readable and cancellable, whatever the
    // caller's exclusion now: it gates new dispatch, not paid work in flight.
    const { excludedProviders: _excluded, ...reopening } = context ?? {};
    const first = this.#batchCandidates(address, format, reopening, deploymentId).next();
    // Nothing says which key of a pooled deployment submitted the job.
    if (first.done !== true && !first.value.pooled) {
      const { driver, identity, operation, origin, headers, authorizer } = first.value;
      if (binding === await nativeBatchBinding(identity.deployment, operation, origin, headers, this.#ports.nativeBatch)) {
        const authorize = authorizer();
        observeBatchDispatch(context, { publicModelId: address.publicModelId, deploymentId, providerId: identity.deployment.providerId, operation: format });
        return driver.open(nativeBatchConnection(format, origin, headers, authorize, this.#ports.fetchImpl ?? fetch), upstreamId);
      }
    }
    throw new CompiledGroupError('Native Batch job is unavailable', { kind: 'NotFound' });
  }

  /**
   * The one account a caller keeps Gemini Files in: the account behind every
   * ready Gemini deployment the caller may reach whose API origin is a
   * reviewed file origin of its provider. A request naming one of those
   * files binds to the same account (`bindFileReferences`), so a file kept
   * here is read there. None is refused, and so is more than one (two
   * credentials, or a pool of keys), since a file lives in exactly one.
   */
  async providerFileAccount(context?: CompiledBatchContext): Promise<CompiledProviderFileAccount> {
    const scope = context?.exposureScope;
    const exclusion = snapshotCallCredentials(context);
    const inScope = (publicModelId: string) => scope?.kind !== 'models' || scope.publicModelIds.includes(publicModelId);
    const groups = new Set<CompiledPublicGroup>();
    for (const target of this.#directory.targets()) {
      if (target instanceof CompiledPublicGroup) {
        if (target.group.enabled && inScope(target.group.publicModelId)) groups.add(target);
      } else if (target.enabled && inScope(target.publicModelId)) {
        for (const candidate of compiledModelGroupCandidates(target)) if (candidate.group.enabled && !this.#directory.owners.isForeign(candidate)) groups.add(candidate);
      }
    }
    const accounts = new Map<string, { readonly identity: CompiledBindingIdentity; readonly operation: CompiledOperationContract }>();
    for (const group of groups) {
      for (const { binding: { deployment } } of approvalOf(group).members) {
        const operation = deployment.operations.find((candidate) => candidate.operationId === memberSlice(group.group, deployment).operationId);
        if (operation?.providerDialectId !== GEMINI_FILE_STORE_DIALECT) continue;
        if (providerFileUrlOwner(`${deployment.providerApiOrigin}/`) !== deployment.providerId) continue;
        if (!this.#keys.dispatchable(exclusion, group.tenantId, deployment)) continue;
        for (const account of this.#keys.keyedIdentities(exclusion, group.tenantId, deployment, fileReferenceAccount)) {
          if (!accounts.has(account)) accounts.set(account, { identity: { tenantId: group.tenantId, deployment }, operation });
        }
      }
    }
    if (accounts.size === 0) throw new CompiledGroupError('no Gemini model this key may use keeps files on this gateway', { kind: 'NotFound' });
    if (accounts.size > 1) throw unsupportedRequestError('Files need exactly one Google key, and this key reaches more than one');
    const { identity, operation } = accounts.values().next().value!;
    const endpoint = resolveCompiledEndpoint(identity, this.#ports.slotResolver);
    const origin = new URL(endpoint.origin);
    // The store's paths sit at the origin's root; a path-scoped override has none.
    if (origin.pathname !== '/') throw unsupportedRequestError('Files are unavailable through a path-scoped Gemini endpoint');
    const keys = this.#keys.keyOrder(exclusion, identity.tenantId, identity.deployment);
    const authorize = keys === undefined ? this.#ports.authentication.resolve(identity, operation) : keys[0]!.authorizer(operation);
    const url = `${origin.origin}/v1beta/files`;
    const authorization = requestAuthorization(authorize, origin.origin);
    const headers = await authorization.headers({ method: 'GET', url, headers: endpoint.headers, body: '' }, context?.signal ?? new AbortController().signal);
    const account = await providerFileIdentity(url, headers);
    if (account === undefined) throw unsupportedRequestError('Files need a Google API key');
    return Object.freeze({
      providerId: identity.deployment.providerId,
      account,
      origin: origin.origin,
      send: providerFileSender(origin.origin, endpoint.headers, requireProviderFileAccount(authorize, account), this.#ports.fetchImpl ?? fetch),
    });
  }

  /** Dispatchable Batch deployments in order; once exhausted, whether exclusion removed one that has a driver. */
  *#batchCandidates(
    address: CompiledPublicAddress,
    format: NativeBatchOperation,
    context?: CompiledBatchContext,
    pinnedDeploymentId?: string,
  ) {
    const scope = context?.exposureScope;
    if (scope?.kind === 'models' && !scope.publicModelIds.includes(address.publicModelId)) {
      throw new CompiledGroupError('public address is outside the authenticated exposure scope', { kind: 'NotFound' });
    }
    const exclusion = snapshotCallCredentials(context);
    const target = this.#transports.resolve(address);
    const modelGroup = target instanceof CompiledPublicGroup ? undefined : this.#directory.admittedModelGroup(target, exclusion);
    // Native Batch runs on this configuration's own deployments only.
    const groups = target instanceof CompiledPublicGroup ? [target] : rankedCandidates(modelGroup!).filter((group) => !this.#directory.owners.isForeign(group));
    let excluded = false;
    const confined: CompiledDeployment[] = [];
    // The ones this call could dispatch to without its own pin: all a pin refusal may recommend.
    const servable = new Set<string>();
    let candidateRefusal: CompiledProviderConfinementError | undefined;
    for (const group of groups) {
      const candidateContext = modelGroup === undefined ? exclusion : modelGroupProviderContext(modelGroup.modelGroup, group, exclusion);
      // Batch queues are separate from the engine's real-time key cooling.
      // The job goes to the first provider of the caller's order that can run it.
      for (const { binding: { deployment } } of orderByProviders(this.#eligibility.orderedMembers(group), exclusion.providerOrder, memberProvider)) {
        if (pinnedDeploymentId !== undefined && deployment.deploymentId !== pinnedDeploymentId) continue;
        const operation = deployment.operations.find((operation) => operation.operationId === memberSlice(group.group, deployment).operationId);
        if (operation === undefined) continue;
        const driver = nativeBatchDriver(deployment, operation, format, this.#ports.nativeBatch);
        if (driver === undefined) continue;
        confined.push(deployment);
        if (this.#keys.dispatchable(withoutRequestPin(candidateContext), group.tenantId, deployment)) servable.add(deployment.deploymentId);
        if (!providerAllowed(candidateContext.providerConfinement, deployment.providerId)) {
          try { assertProviderConfinement(candidateContext, [deployment]); } catch (error) {
            if (!(error instanceof CompiledProviderConfinementError)) throw error;
            candidateRefusal ??= error;
          }
          continue;
        }
        excluded ||= excludesProvider(exclusion, deployment);
        const identity = { tenantId: group.tenantId, deployment };
        if (!this.#keys.dispatchable(candidateContext, group.tenantId, deployment)) continue;
        const endpoint = resolveCompiledEndpoint(identity, this.#ports.slotResolver);
        const origin = nativeBatchOrigin(deployment, endpoint, this.#ports.nativeBatch);
        if (origin === undefined) continue;
        yield {
          driver, identity, operation, origin, headers: endpoint.headers, pooled: this.#keys.pooled(exclusion, group.tenantId, deployment),
          // Only a host that lists no keys signs with its one credential.
          authorizer: () => {
            const keys = this.#keys.keyOrder(exclusion, group.tenantId, deployment);
            return keys === undefined ? this.#ports.authentication.resolve(identity, operation) : keys[0]!.authorizer(operation);
          },
        };
      }
    }
    assertProviderConfinement(exclusion, confined, undefined, { servable: (deployment) => servable.has(deployment.deploymentId) });
    if (candidateRefusal !== undefined) throw candidateRefusal;
    return { excluded };
  }
}
