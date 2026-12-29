import { parseServingSelection, type CompiledServingSelection } from '../contracts/serving-selection.js';
import type { NamedFallbackTerminalObservation } from '../groups/named-fallback-observation.js';
import { canonicalStringify } from '@tokedex/core/ir';
import { CompiledGroupError } from '../groups/compiled-group-errors.js';
import type { CompiledExecutionContext } from '../host/execution-context.js';
import type { CompiledDeploymentServingReceipt, CompiledProviderManagedServingReceipt, CompiledServingReceipt } from '../contracts/receipts.js';
import { deepFreeze, type CompiledPublicGroup, type CompiledPublicModelGroup, approvalOf } from '../groups/approved-groups.js';
import { Owners, type ForeignSide } from '../groups/owners.js';
import type { GroupDirectory } from '../loading/group-directory.js';
import type { ModelGroupScope } from '../groups/model-group-scope.js';

/** The receipt of who served a turn, and whether a receipt a follow-up brings still names a target here. */
export class ServingReceipts {
  readonly #directory: GroupDirectory;
  readonly #owners: Owners<ServingReceipts>;

  constructor(directory: GroupDirectory, foreign: ForeignSide<ServingReceipts> | undefined) {
    this.#directory = directory;
    this.#owners = new Owners(this, foreign);
  }

  servingReceipt(root: CompiledPublicGroup, serving: CompiledPublicGroup, deploymentId: string, modelGroup?: CompiledPublicModelGroup, selection?: CompiledServingSelection): CompiledDeploymentServingReceipt {
    return deepFreeze({
      authority: {
        tenantId: modelGroup?.tenantId ?? root.tenantId,
        configurationRevision: modelGroup?.configurationRevision ?? root.configurationRevision,
        configurationContentDigest: modelGroup?.configurationContentDigest ?? root.configurationContentDigest,
      },
      root: {
        groupId: root.group.groupId,
        clientDialectId: root.group.clientDialectId,
        publicModelId: modelGroup?.publicModelId ?? root.group.publicModelId,
      },
      serving: {
        ...(modelGroup === undefined ? {} : { modelGroupId: modelGroup.modelGroupId }),
        groupId: serving.group.groupId,
        deploymentId,
        ...(selection === undefined ? {} : { selection }),
      },
    });
  }

  providerManagedServingReceipt(root: CompiledPublicGroup, dispatch: CompiledPublicGroup, observation: NamedFallbackTerminalObservation, modelGroup?: CompiledPublicModelGroup, selection?: CompiledServingSelection): CompiledProviderManagedServingReceipt {
    const base = this.servingReceipt(root, dispatch, observation.dispatchTarget.originDeploymentId, modelGroup);
    if (!approvalOf(dispatch).providerManagedFallback.defaultEnabled || observation.member.kind !== 'default') throw new CompiledGroupError('provider-managed serving policy is unavailable');
    return deepFreeze({ kind: 'provider-managed', authority: base.authority, root: base.root,
      dispatch: { groupId: dispatch.group.groupId, deploymentId: observation.dispatchTarget.originDeploymentId, ...(modelGroup === undefined ? {} : { modelGroupId: modelGroup.modelGroupId }) },
      serving: { provider: 'anthropic', model: observation.servingModel, ...(selection === undefined ? {} : { selection }) },
    });
  }

  #providerManagedReceiptDispatch(root: CompiledPublicGroup, receipt: CompiledProviderManagedServingReceipt): CompiledPublicGroup {
    const dispatch = this.#directory.group(receipt.dispatch.groupId);
    const primary = dispatch === undefined ? undefined : approvalOf(dispatch).members.find((member) => member.deploymentId === receipt.dispatch.deploymentId)?.binding;
    if (dispatch === undefined || primary === undefined || !approvalOf(dispatch).providerManagedFallback.defaultEnabled || !this.#directory.reachableFrom(root, dispatch.group.groupId)
      || root.group.clientDialectId !== 'anthropic.messages' || receipt.serving.provider !== 'anthropic') throw new CompiledGroupError('provider-managed continuation receipt is outside current authority', { kind: 'NotFound' });
    return dispatch;
  }

  validateServingReceipt(root: CompiledPublicGroup, receipt: CompiledServingReceipt): CompiledPublicGroup {
    if (receipt.kind === 'provider-managed') {
      if (receipt.dispatch.modelGroupId !== undefined || receipt.authority.tenantId !== root.tenantId || receipt.authority.configurationRevision !== root.configurationRevision || receipt.authority.configurationContentDigest !== root.configurationContentDigest || canonicalStringify(receipt.root) !== canonicalStringify(this.servingReceipt(root, root, receipt.dispatch.deploymentId).root)) throw new CompiledGroupError('provider-managed continuation receipt is outside addressed authority', { kind: 'NotFound' });
      return this.#providerManagedReceiptDispatch(root, receipt);
    }
    if (
      receipt.serving.modelGroupId !== undefined
      || receipt.authority.tenantId !== root.tenantId
      || receipt.authority.configurationRevision !== root.configurationRevision
      || receipt.authority.configurationContentDigest !== root.configurationContentDigest
      || receipt.root.groupId !== root.group.groupId
      || receipt.root.clientDialectId !== root.group.clientDialectId
      || receipt.root.clientDialectId !== root.group.clientDialectId
      || receipt.root.publicModelId !== root.group.publicModelId
    ) throw new CompiledGroupError('compiled native continuation receipt is outside the addressed authority', { kind: 'NotFound' });
    const serving = this.#directory.group(receipt.serving.groupId);
    if (
      serving === undefined
      || !serving.group.enabled
      || !this.#directory.reachableFrom(root, serving.group.groupId)
      || !approvalOf(serving).members.some((member) => member.deploymentId === receipt.serving.deploymentId)
    ) throw new CompiledGroupError('compiled native continuation target is unavailable', { kind: 'NotFound' });
    return serving;
  }

  /** A ModelGroup receipt pins the candidate it names, and only through the ModelGroup that issued it. */
  validateModelGroupReceipt(handle: CompiledPublicModelGroup, receipt: CompiledServingReceipt): { readonly candidate: CompiledPublicGroup; readonly serving: CompiledPublicGroup } {
    const approved = this.#directory.admittedModelGroup(handle);
    if (receipt.serving.selection !== undefined) {
      let selection: CompiledServingSelection;
      try { selection = parseServingSelection(receipt.serving.selection); }
      catch { throw new CompiledGroupError('compiled continuation selection is malformed', { kind: 'NotFound' }); }
      if (selection.attempts.length > approved.modelGroup.models.length) throw new CompiledGroupError('compiled continuation selection trace is outside the ModelGroup', { kind: 'NotFound' });
      if (selection.position !== undefined && selection.position > approved.modelGroup.models.length) throw new CompiledGroupError('compiled continuation selection position is outside the ModelGroup', { kind: 'NotFound' });
    }
    if (receipt.kind === 'provider-managed') {
      const candidate = approved.candidates.find((entry) => entry.group.groupId === receipt.root.groupId);
      if (candidate === undefined || receipt.dispatch.modelGroupId !== handle.modelGroupId || receipt.authority.tenantId !== handle.tenantId || receipt.authority.configurationContentDigest !== handle.configurationContentDigest || receipt.authority.configurationRevision !== handle.configurationRevision || receipt.root.publicModelId !== handle.publicModelId || receipt.root.clientDialectId !== handle.clientDialectId) throw new CompiledGroupError('provider-managed continuation receipt is outside addressed ModelGroup', { kind: 'NotFound' });
      return { candidate, serving: this.#owners.ofGroup(candidate).#providerManagedReceiptDispatch(candidate, receipt) };
    }
    if (
      receipt.serving.modelGroupId !== handle.modelGroupId
      || receipt.authority.tenantId !== handle.tenantId
      || receipt.authority.configurationRevision !== handle.configurationRevision
      || receipt.authority.configurationContentDigest !== handle.configurationContentDigest
      || receipt.root.clientDialectId !== handle.clientDialectId
      || receipt.root.publicModelId !== handle.publicModelId
    ) throw new CompiledGroupError('compiled native continuation receipt is outside the addressed authority', { kind: 'NotFound' });
    const candidate = approved.candidates.find((entry) => entry.group.groupId === receipt.root.groupId);
    const serving = candidate === undefined ? undefined : this.#directory.groupBeside(candidate, receipt.serving.groupId);
    if (
      candidate === undefined
      || serving === undefined
      || !serving.group.enabled
      || !this.#directory.reachableFrom(candidate, serving.group.groupId)
      || !approvalOf(serving).members.some((member) => member.deploymentId === receipt.serving.deploymentId)
    ) throw new CompiledGroupError('compiled native continuation target is unavailable', { kind: 'NotFound' });
    return { candidate, serving };
  }

  selectionReceipt(scope: ModelGroupScope | undefined, servedModel?: string): CompiledServingSelection | undefined {
    const selected = scope?.selection;
    if (selected === undefined) return undefined;
    const candidate = servedModel === undefined ? selected.candidate
      : [...selected.state.positions.keys()].find((entry) => entry.group.canonicalModelId === servedModel);
    if (candidate === undefined) return {
      strategy: selected.state.strategy, fallbackTarget: { model: servedModel! },
      attempts: [...selected.state.attempts, { model: servedModel!, result: 'served' }],
    };
    return {
      strategy: selected.state.strategy,
      position: selected.state.positions.get(candidate)!,
      keys: selected.state.keys.get(candidate) ?? {},
      attempts: [...selected.state.attempts, { model: servedModel ?? selected.candidate.group.canonicalModelId, result: 'served' }],
    };
  }

  pinnedServing(root: CompiledPublicGroup, context: CompiledExecutionContext, scope: ModelGroupScope | undefined): CompiledPublicGroup | undefined {
    const receipt = context.requiredServingReceipt;
    if (receipt === undefined) return undefined;
    if (scope === undefined) return this.validateServingReceipt(root, receipt);
    const pinned = scope.origin.receiptTarget(receipt);
    if (pinned.candidate !== root) throw new CompiledGroupError('compiled native continuation receipt is outside the addressed authority', { kind: 'NotFound' });
    return pinned.serving;
  }
}
