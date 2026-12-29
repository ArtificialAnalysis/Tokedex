import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import { canonicalJson } from '@tokedex/provider-configuration/strategy';
import { evaluateMemberBehavior } from '../contracts/request-behavior.js';
import { emulatesStopSequences, stopSequences, type StopEmulationOperation } from '../admission/stop-emulation.js';
import {
  analyzeAnthropicRequest,
  ANTHROPIC_MESSAGES_PROFILE,
  compiledAnthropicFallbackIntent,
  analyzeCompiledAnthropicFallbackRequest,
  hasCompiledAnthropicMessageEffort,
} from '@tokedex/codecs/anthropic';
import { NamedFallbackObservationSession, type NamedFallbackTerminalObservation } from '../groups/named-fallback-observation.js';
import type { NativeFallbackWitness } from './native-fallback-witness.js';
import { MAX_BUFFERED_STREAM_BYTES } from '../continuation/response-store-limits.js';
import { continuableTerminalResponse, nativeRequestPreservationCapability, FidelityError, type CanonicalResponseRequest } from '@tokedex/core/ir';
import { approvedCompiledRequestGuard, type CompiledAdapterBinding } from '../bindings/compiled-bindings.js';
import { memberProviderManagedFallback } from '@tokedex/provider-configuration/provider-managed-fallback';
import { deploymentMessagesWire } from '../bindings/messages-wire.js';
import { CompiledTargetPermissionError, CompiledProviderConfinementError, CompiledGroupError } from '../groups/compiled-group-errors.js';
import type { CompiledExecutionContext } from '../host/execution-context.js';
import { assertProviderConfinement } from '../groups/provider-limits.js';
import { REQUEST_CREDENTIALS, type CredentialContext } from '../credentials/call-context.js';
import { type CompiledGroupMember, type ApprovedModelGroup, deepFreeze, CompiledPublicGroup, approvalOf } from '../groups/approved-groups.js';
import { carryRequestAdmission } from '../admission/request-admission-marks.js';
import { fallbackStopRefusal, requestCapabilityRefusal } from '../admission/request-state.js';
import { exceedsDeploymentOutputMaximum } from '../admission/client-profiles.js';
import type { MemberEligibility } from '../admission/member-eligibility.js';
import type { GroupDirectory } from '../loading/group-directory.js';
import type { KeySelection } from '../credentials/key-selection.js';
import type { ServingReceipts } from '../affinity/serving-receipts.js';
import { type NamedFallbackPlan, type ModelGroupScope, modelGroupProviderContext, messagesSlice } from '../groups/model-group-scope.js';
import { memberAdmits } from '../admission/member-request.js';

/** Fallback a provider runs inside one call: whether a request may use it, and how its outcome is observed. */
export class NativeFallback {
  readonly #directory: GroupDirectory;
  readonly #keys: KeySelection;
  readonly #eligibility: MemberEligibility;
  readonly #receipts: ServingReceipts;

  constructor(directory: GroupDirectory, keys: KeySelection, eligibility: MemberEligibility, receipts: ServingReceipts) {
    this.#directory = directory;
    this.#keys = keys;
    this.#eligibility = eligibility;
    this.#receipts = receipts;
  }

  // A Group offers a fallback some member offers; a request that uses it
  // goes only through a member that offers it itself.
  #memberFallback(group: CompiledPublicGroup, member: CompiledGroupMember): ReturnType<typeof memberProviderManagedFallback> {
    const approved = approvalOf(group);
    const operation = member.binding.deployment.operations.find((candidate) => candidate.operationId === memberSlice(group.group, member.binding.deployment).operationId);
    if (operation === undefined) throw new CompiledGroupError('admitted member operation is missing');
    return memberProviderManagedFallback(operation.effectiveBehaviorBindings, { contracts: approved.behaviorContracts, domains: approved.parameterDomains });
  }

  namedFallbackAdmission(root: CompiledPublicGroup, request: CanonicalResponseRequest, context: CompiledExecutionContext, modelGroup?: ApprovedModelGroup): NamedFallbackPlan | undefined {
    const rootSlice = messagesSlice(root);
    if (rootSlice === undefined || root.group.clientDialectId !== 'anthropic.messages') return undefined;
    const association = Object.freeze({ clientDialectId: root.group.clientDialectId, requestContractId: rootSlice.requestContractId });
    const intent = compiledAnthropicFallbackIntent(request, association);
    if (intent === undefined || intent.kind === 'named' && intent.targets.length === 0) return undefined;
    // An opaque provider-default target set cannot prove confinement.
    if (intent.kind === 'default' && context.providerConfinement?.length) throw new CompiledProviderConfinementError(context.providerConfinement[0]!.source);
    const capabilityRefusal = requestCapabilityRefusal(root, rootSlice, request);
    // Provider-default delegation has no sealed target set to narrow.
    if (capabilityRefusal !== undefined && intent.kind === 'default') throw capabilityRefusal;
    const filtered = modelGroup?.tree.strategy.pipeline.some((step) => 'filter' in step) === true;
    const qualifying = new Set(modelGroup?.selection.ranked.map((member) => member.modelId));
    const excludesMember = modelGroup?.modelGroup.models.some((member) => !qualifying.has(member.modelId)) === true;
    if (intent.kind !== 'named') {
      if (intent.kind === 'default' && context.exposureScope?.kind !== 'unrestricted') throw new CompiledTargetPermissionError('$.fallbacks');
      if (intent.kind === 'default' && (filtered || excludesMember)) throw new FidelityError([{ path: '$.fallbacks', feature: `ModelGroup ${modelGroup.modelGroup.publicModelId} strategy ${filtered ? 'has a filter' : 'excludes a member'}; provider-default delegation cannot enforce it`, fidelity: 'unsupported' }], 'request');
      const passedOver = new Set<CompiledAdapterBinding>();
      const unreviewed = () => new FidelityError([{ path: '$.fallbacks', feature: 'provider-managed default policy is not reviewed for this dispatch', fidelity: 'unsupported' }], 'request');
      const members = this.#directory.reachableGroups(root).flatMap((group) => this.#eligibility.capableMembers(group, request).filter((member) => this.#keys.dispatchable(context, group.tenantId, member.binding.deployment)).flatMap((member) => {
        const primary = member.binding.deployment;
        if (intent.kind === 'default' && !approvalOf(group).providerManagedFallback.defaultEnabled) throw unreviewed();
        if (intent.kind === 'default' && !this.#memberFallback(group, member).defaultEnabled) {
          passedOver.add(member.binding);
          return [];
        }
        // A default or credited fallback serves a model the request does not name, so no reviewed fact covers its stop.
        if (stopSequences(request).length > 0) throw fallbackStopRefusal();
        const analysis = analyzeAnthropicRequest({ ...request, model: primary.upstreamModelId }, ANTHROPIC_MESSAGES_PROFILE, 'strict', deploymentMessagesWire(primary));
        if (analysis.fidelity === 'unsupported') throw new FidelityError([{ path: '$.fallbacks', feature: 'protected native request requires unmodified primary controls', fidelity: 'unsupported' }], 'request');
        return [Object.freeze({ primary: member.binding, targets: Object.freeze([]), kind: intent.kind })];
      }));
      if (intent.kind === 'default' && members.length === 0) throw unreviewed();
      return Object.freeze({ kind: intent.kind, capability: nativeRequestPreservationCapability(request)!, association, targets: Object.freeze([]), members: Object.freeze(members), targetGroups: new Map(), ...(passedOver.size === 0 ? {} : { passedOver }) });
    }
    const scope = context.exposureScope;
    const grants = scope?.kind === 'models' ? new Set(scope.publicModelIds) : undefined;
    const refuse = (index: number, suffix = '.model'): never => { throw new FidelityError([{ path: `$.fallbacks[${index}]${suffix}`, feature: 'native fallback target is outside admitted authority or capability', fidelity: 'unsupported' }], 'request'); };
    const groups = this.#directory.groups().filter((group) => group.tenantId === root.tenantId && group.group.enabled && group.group.clientDialectId === root.group.clientDialectId && messagesSlice(group) !== undefined);
    const targetBindings = [...new Map(groups.flatMap((group) => approvalOf(group).members).filter((member) => member.binding.deployment.enabled).map((member) => [member.deploymentId, member.binding])).values()];
    const permittedGroup = (binding: CompiledAdapterBinding): CompiledPublicGroup | undefined => {
      if (scope === undefined) return undefined;
      return [...this.#directory.targets()].flatMap((exposure) => {
        const address = exposure instanceof CompiledPublicGroup ? exposure.group : exposure;
        if (exposure.tenantId !== root.tenantId || address.clientDialectId !== root.group.clientDialectId || (grants !== undefined && !grants.has(address.publicModelId))) return [];
        // A ModelGroup grant admits its engine walk, not a separate raw endpoint.
        const exposed = exposure instanceof CompiledPublicGroup ? [exposure] : [];
        return exposed.filter((group) => group.group.enabled
          && group.group.clientDialectId === root.group.clientDialectId
          && messagesSlice(group)?.nativeOperationId === rootSlice.nativeOperationId
          && messagesSlice(group)?.requestContractId === rootSlice.requestContractId
          && messagesSlice(group)?.replayContractId === rootSlice.replayContractId
          && approvalOf(group).members.some((member) => member.binding === binding));
      }).sort((left, right) => left.group.groupId.localeCompare(right.group.groupId))[0];
    };
    const targetGroups = new Map<CompiledAdapterBinding, CompiledPublicGroup>();
    // A member whose own targets lack a requested one is passed over; the
    // request is refused only when no member offers every target it names.
    const notOffered = Symbol('member does not offer the target');
    let unofferedIndex: number | undefined;
    // A member whose chain has a model that would end its answer at a stop in
    // its reasoning is passed over; with no other member the stop is refused.
    const keepsStop = (operation: StopEmulationOperation | undefined) => operation !== undefined && !emulatesStopSequences(operation);
    const stopped = stopSequences(request).length > 0;
    const stopNotKept = Symbol('chain cannot keep the stop');
    let stopRefused = false;
    const passedOver = new Set<CompiledAdapterBinding>();
    const members = this.#directory.reachableGroups(root).flatMap((group) => this.#eligibility.capableMembers(group, request).filter((member) => this.#keys.dispatchable(context, group.tenantId, member.binding.deployment)).flatMap((member) => {
     try {
      const offered = this.#memberFallback(group, member).targetModelIds;
      const primary = member.binding.deployment;
      if (stopped && !keepsStop(primary.operations.find((operation) => operation.operationId === messagesSlice(group)!.operationId))) throw stopNotKept;
      const primaryAnalysis = analyzeAnthropicRequest({ ...request, model: primary.upstreamModelId }, ANTHROPIC_MESSAGES_PROFILE, 'strict', deploymentMessagesWire(primary));
      if (primaryAnalysis.fidelity === 'unsupported') throw new FidelityError([{ path: '$.fallbacks', feature: 'native fallback chain requires an unmodified admitted primary request', fidelity: 'unsupported' }], 'request');
      const seen = new Set<string>([primary.upstreamModelId]);
      const targets = intent.targets.map((target, index) => {
        const matches = targetBindings.filter(({ deployment }) => deployment.upstreamModelId === target.model
          && deployment.providerApiId === primary.providerApiId && deployment.providerApiOrigin === primary.providerApiOrigin
          && deployment.providerTenantId === primary.providerTenantId
          && canonicalJson(deployment.slotResolverRefs ?? null) === canonicalJson(primary.slotResolverRefs ?? null)
          && deployment.credentialResolverRef.kind === primary.credentialResolverRef.kind
          && deployment.credentialResolverRef.reference === primary.credentialResolverRef.reference
          && groups.some((candidate) => messagesSlice(candidate)!.nativeOperationId === messagesSlice(group)!.nativeOperationId
            && messagesSlice(candidate)!.requestContractId === messagesSlice(group)!.requestContractId
            && messagesSlice(candidate)!.replayContractId === messagesSlice(group)!.replayContractId
            && approvalOf(candidate).members.some((entry) => entry.binding.deployment.deploymentId === deployment.deploymentId)));
        // A member that does not offer this target, or has no deployment of
        // its own serving that name (another ProviderAPI may serve the same
        // model under it), is passed over: the request is refused only when
        // no member can serve it. A target the caller may not reach is still
        // refused as such, and an ambiguous match, origin, account, grant and
        // target checks below still apply to any serving chain.
        const named = targetBindings.filter(({ deployment }) => deployment.upstreamModelId === target.model);
        if (matches.length === 0 || !named.some(({ deployment }) => offered.includes(deployment.modelId))) {
          if (named.length > 0 && named.every((candidate) => permittedGroup(candidate) === undefined)) throw new CompiledTargetPermissionError(`$.fallbacks[${index}].model`);
          unofferedIndex ??= index;
          throw notOffered;
        }
        if (matches.length !== 1) refuse(index);
        const binding = matches[0]!;
        const deployment = binding.deployment;
        const permitted = permittedGroup(binding);
        if (permitted === undefined) throw new CompiledTargetPermissionError(`$.fallbacks[${index}].model`);
        if (modelGroup !== undefined && !qualifying.has(deployment.modelId)
          && (filtered || modelGroup.modelGroup.models.some((member) => member.modelId === deployment.modelId))) {
          throw new FidelityError([{ path: `$.fallbacks[${index}].model`, feature: `Native fallback target ${target.model}: ModelGroup ${modelGroup.modelGroup.publicModelId} strategy excludes it`, fidelity: 'unsupported' }], 'request');
        }
        targetGroups.set(binding, permitted);
        if (approvalOf(group).providerManagedFallback.targetModelIds.includes(deployment.modelId) && !offered.includes(deployment.modelId)) {
          unofferedIndex ??= index;
          throw notOffered;
        }
        if (seen.has(deployment.upstreamModelId) || !approvalOf(group).providerManagedFallback.targetModelIds.includes(deployment.modelId)
          || deployment.providerApiId !== primary.providerApiId || deployment.providerApiOrigin !== primary.providerApiOrigin
          || deployment.providerTenantId !== primary.providerTenantId
          || canonicalJson(deployment.slotResolverRefs ?? null) !== canonicalJson(primary.slotResolverRefs ?? null)
          || deployment.credentialResolverRef.kind !== primary.credentialResolverRef.kind
          || deployment.credentialResolverRef.reference !== primary.credentialResolverRef.reference) refuse(index);
        seen.add(deployment.upstreamModelId);
        const targetGroup = groups.find((candidate) => approvalOf(candidate).members.some((entry) => entry.binding === binding)
          && messagesSlice(candidate)!.nativeOperationId === messagesSlice(group)!.nativeOperationId
          && messagesSlice(candidate)!.requestContractId === messagesSlice(group)!.requestContractId
          && messagesSlice(candidate)!.replayContractId === messagesSlice(group)!.replayContractId);
        if (targetGroup === undefined) refuse(index);
        const effective = analyzeCompiledAnthropicFallbackRequest(request, association, index, {
          model: primary.upstreamModelId,
          ...(primary.limits.maxOutputTokens === undefined ? {} : { ceiling: primary.limits.maxOutputTokens }),
          messagesWire: deploymentMessagesWire(primary),
        });
        approvedCompiledRequestGuard(binding, messagesSlice(targetGroup!)!.operationId)(effective);
        if (exceedsDeploymentOutputMaximum(effective, deployment)) refuse(index, '.max_tokens');
        if (!memberAdmits(targetGroup!, { deploymentId: deployment.deploymentId, binding }, effective)) {
          if (capabilityRefusal !== undefined) throw capabilityRefusal;
          refuse(index);
        }
        const analysis = analyzeAnthropicRequest(effective, ANTHROPIC_MESSAGES_PROFILE, 'strict', deploymentMessagesWire(deployment));
        if (analysis.fidelity === 'unsupported') {
          const issue = analysis.issues.find((entry) => entry.fidelity === 'unsupported');
          const suffix = issue?.path.startsWith('$.reasoning') === true ? '.thinking' : issue?.path.startsWith('$.text') === true ? '.output_config' : '';
          refuse(index, suffix);
        }
        const maximum = effective.maxOutputTokens ?? deployment.limits.maxOutputTokens;
        if (effective.reasoning?.budgetTokens != null && (maximum === undefined || effective.reasoning.budgetTokens >= maximum)) refuse(index, '.thinking.budget_tokens');
        // A chain cannot inherit a candidate's permissive approximation or
        // drop signed state/control to make an otherwise invalid target fit.
        // The effective clone has no native per-message effort evidence.
        // Check both the public ceiling and the exact selected target operation.
        const targetOperation = deployment.operations.find((operation) => operation.operationId === messagesSlice(targetGroup!)!.operationId);
        if (stopped && !keepsStop(targetOperation)) throw stopNotKept;
        if (hasCompiledAnthropicMessageEffort(request)) {
          const approved = approvalOf(targetGroup!);
          if (targetOperation === undefined || evaluateMemberBehavior(
            [{ capabilityId: 'reasoning.per-message-effort', parameters: [] }],
            messagesSlice(targetGroup!)!.effectiveBehaviorBindings, targetOperation.effectiveBehaviorBindings,
            approved.behaviorContracts, approved.parameterDomains, {}, targetOperation.operationId,
          ).some((result) => result.kind !== 'supported')) refuse(index);
        }
        this.#eligibility.preparedRequest(targetGroup!, carryRequestAdmission(request, { ...effective, model: targetGroup!.group.publicModelId, fidelity: 'strict' }));
        const targetContext = modelGroup === undefined ? context : modelGroupProviderContext(modelGroup.modelGroup, targetGroup!, context);
        assertProviderConfinement(targetContext, [deployment]);
        if (!this.#keys.dispatchable(targetContext, root.tenantId, deployment)) refuse(index);
        return binding;
      });
      return [Object.freeze({ primary: member.binding, targets: Object.freeze(targets) })];
     } catch (error) {
      if (error === notOffered || error === stopNotKept) {
        if (error === stopNotKept) stopRefused = true;
        passedOver.add(member.binding);
        return [];
      }
      throw error;
     }
    }));
    if (members.length === 0 && stopRefused) throw fallbackStopRefusal();
    if (members.length === 0 && unofferedIndex !== undefined) refuse(unofferedIndex);
    return Object.freeze({ kind: 'named', capability: nativeRequestPreservationCapability(request)!, association, targets: intent.targets, members: Object.freeze(members), targetGroups, ...(passedOver.size === 0 ? {} : { passedOver }) });
  }

  nativeFallbackSession(root: CompiledPublicGroup, current: CompiledPublicGroup, context: CompiledExecutionContext, scope: ModelGroupScope | undefined, namedFallbackPlan: NamedFallbackPlan | undefined, nativeWitness: NativeFallbackWitness | undefined): NamedFallbackObservationSession | undefined {
    return namedFallbackPlan === undefined ? undefined : new NamedFallbackObservationSession(namedFallbackPlan.members, MAX_BUFFERED_STREAM_BYTES, undefined, {
      dispatchTarget: nativeWitness!.dispatchTarget,
      commit: async (observation: NamedFallbackTerminalObservation) => {
        const targetGroup = observation.serving === observation.member.primary ? current : observation.serving === undefined ? undefined : namedFallbackPlan.targetGroups.get(observation.serving);
        if (namedFallbackPlan.kind !== 'default' && targetGroup === undefined) throw new CompiledGroupError('native serving exposure is unavailable');
        const selection = this.#receipts.selectionReceipt(scope, namedFallbackPlan.kind === 'default' ? undefined : targetGroup!.group.canonicalModelId);
        const providerKey = (context as CredentialContext)[REQUEST_CREDENTIALS]?.signed.get(observation.member.primary.deployment.deploymentId)?.key;
        const receipt = deepFreeze({
          ...(namedFallbackPlan.kind === 'default' ? this.#receipts.providerManagedServingReceipt(root, current, observation, scope?.handle, selection) : this.#receipts.servingReceipt(root, targetGroup!, observation.serving!.deployment.deploymentId, scope?.handle, selection)),
          ...(providerKey === undefined ? {} : { providerKey }),
        });
        await context.beforeNativeContinuationCommit?.(structuredClone(observation.response), structuredClone(receipt));
        context.signal?.throwIfAborted();
        context.onServingReceipt?.(receipt);
        if (continuableTerminalResponse(observation.response)) await nativeWitness!.commit(observation);
      },
    });
  }
}
