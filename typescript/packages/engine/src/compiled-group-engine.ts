import type { CanonicalResponseRequest, ModelInvocationResult, ModelStreamEvent } from '@tokedex/core/ir';
import type { CompiledProviderFileAccount } from './files/provider-file-account.js';
import type { CompiledBatchJob, CompiledBatchLocator, CompiledBatchSubmission } from './batch/native-batch.js';
import type { NativeBatchLifecycle } from './batch/native-batch-wire.js';
import { CompiledGroupError } from './groups/compiled-group-errors.js';
import type { CompiledEnginePorts } from './host/engine-ports.js';
import type { CompiledProjectedStreamEvent, CompiledPublicAddress, CompiledProjectedResponse, CompiledExecutionContext, CompiledBatchContext, CompiledDiscoveryContext } from './host/execution-context.js';
import { BatchDispatch } from './batch/batch-dispatch.js';
import { PinServability } from './routing/pin-servability.js';
import {
  type CompiledConfigurationIdentity,
  ENGINE_CONFIGURATIONS,
  deepFreeze,
  type addressKey,
  type CompiledInputTokenCount,
  type CompiledPublicGroup,
  type CompiledPublicTarget,
} from './groups/approved-groups.js';
import type {
  CompiledGroupInventory,
  ModelGroupReadiness,
  ModelGroupReadinessInput,
  CompiledModelGroupInventory,
  CompiledUnplacedForeignMembers,
  CompiledForeignMembers,
  CompiledRoutes,
  CompiledDeploymentProfile,
} from './host/inventory-types.js';
import { callerErrors, callerStreamErrors } from './admission/fidelity-decisions.js';
import { GroupInventory } from './discovery/group-inventory.js';
import { MemberEligibility } from './admission/member-eligibility.js';
import { Owners, type ForeignSide } from './groups/owners.js';
import { GroupDirectory } from './loading/group-directory.js';
import { KeySelection } from './credentials/key-selection.js';
import { placeForeignMembers } from './loading/foreign-members.js';
import { TransportSelection } from './routing/transport-selection.js';
import { ServingReceipts } from './affinity/serving-receipts.js';
import { ContinuationAffinity } from './affinity/continuation-affinity.js';
import { NativeFallback } from './fallback/native-fallback.js';
import { MemberRouter } from './execution/member-router.js';
import { CallOptions } from './execution/call-options.js';
import { FileAffinity } from './affinity/file-affinity.js';
import {
  type CompileCompiledGroupsOptions,
  type AdmittedCompiledGroupPlan,
  ADMITTED_PLANS,
  matchingAdmittedPlan,
  snapshotCompileOptions,
  snapshotPorts,
  type CompiledGroupCompilation,
  compileGroups,
} from './loading/group-loading.js';
import { ModelGroupPlanner } from './routing/model-group-plan.js';
import { RequestInspection } from './discovery/request-inspection.js';
import { CallAdmission } from './execution/call-admission.js';
import { ModelGroupWalk } from './execution/model-group-walk.js';
import { TokenCount } from './execution/token-count.js';
import { BufferedResponse } from './execution/buffered-response.js';
import { StreamedResponse } from './execution/streamed-response.js';

/**
 * Owns the compiled public address map and every fallback attempt. A failed
 * replacement is built off to the side, so its prior admitted state remains
 * usable. Legacy `ModelListEntry` configuration never enters this type.
 */
export class CompiledGroupConfiguration {
  readonly #directory: GroupDirectory;
  readonly #ports: CompiledEnginePorts;
  readonly #keys: KeySelection;
  readonly #eligibility: MemberEligibility;
  readonly #transports: TransportSelection;
  readonly #pins: PinServability;
  readonly #receipts: ServingReceipts;
  readonly #affinity: ContinuationAffinity;
  readonly #files: FileAffinity;
  readonly #fallback: NativeFallback;
  readonly #members: MemberRouter;
  readonly #calls: CallOptions;
  readonly #inventory: GroupInventory;
  readonly #batch: BatchDispatch;
  readonly #plans: ModelGroupPlanner;
  readonly #inspection: RequestInspection;
  readonly #admission: CallAdmission;
  readonly #walk: ModelGroupWalk;
  readonly #counts: TokenCount;
  readonly #buffered: BufferedResponse;
  readonly #streamed: StreamedResponse;
  readonly #owners: Owners<CompiledGroupConfiguration>;

  private constructor(compilation: CompiledGroupCompilation, ports: CompiledEnginePorts, foreign?: ForeignSide<CompiledGroupConfiguration>, unplaced: readonly CompiledUnplacedForeignMembers[] = []) {
    const beside = <Part>(part: (owner: CompiledGroupConfiguration) => Part): ForeignSide<Part> | undefined => (foreign === undefined ? undefined : { ...foreign, owner: part(foreign.owner) });
    this.#owners = new Owners(this, foreign);
    this.#directory = new GroupDirectory(compilation, beside((owner) => owner.#directory), unplaced);
    this.#ports = snapshotPorts(ports);
    this.#keys = new KeySelection(this.#ports, beside((owner) => owner.#keys));
    this.#eligibility = new MemberEligibility(this.#directory, this.#keys, this.#ports);
    this.#transports = new TransportSelection(this.#directory, this.#eligibility, this.#ports);
    this.#pins = new PinServability(this.#directory, this.#keys, this.#owners.map((side) => side.#eligibility));
    this.#receipts = new ServingReceipts(this.#directory, beside((owner) => owner.#receipts));
    this.#affinity = new ContinuationAffinity(this.#directory, this.#keys, this.#ports);
    this.#files = new FileAffinity(this.#directory, this.#keys);
    this.#fallback = new NativeFallback(this.#directory, this.#keys, this.#eligibility, this.#receipts);
    this.#members = new MemberRouter(this.#directory, this.#keys, this.#eligibility, this.#ports);
    this.#calls = new CallOptions(this.#keys, this.#affinity, this.#receipts, this.#ports);
    this.#inventory = new GroupInventory(this.#directory, this.#eligibility, this.#transports, this.#ports);
    this.#batch = new BatchDispatch(this.#directory, this.#keys, this.#eligibility, this.#transports, this.#pins, this.#ports);
    this.#plans = new ModelGroupPlanner(this.#directory, this.#keys, this.#eligibility, this.#receipts, this.#affinity, this.#files, this.#owners.map((side) => side.#fallback), this.#ports);
    this.#inspection = new RequestInspection(this.#directory, this.#eligibility, this.#transports, this.#plans);
    this.#admission = new CallAdmission(this.#directory, this.#keys, this.#eligibility, this.#receipts, this.#affinity, this.#files, this.#fallback, this.#ports);
    this.#walk = new ModelGroupWalk(this.#directory, this.#receipts, this.#affinity, this.#files, this.#plans, this.#ports);
    this.#counts = new TokenCount({
      directory: this.#directory,
      keys: this.#keys,
      eligibility: this.#eligibility,
      transports: this.#transports,
      pins: this.#pins,
      receipts: this.#receipts,
      files: this.#files,
      members: this.#members,
      calls: this.#calls,
      walk: this.#walk,
    }, beside((owner) => owner.#counts));
    this.#buffered = new BufferedResponse({
      directory: this.#directory,
      eligibility: this.#eligibility,
      transports: this.#transports,
      pins: this.#pins,
      fallback: this.#fallback,
      members: this.#members,
      calls: this.#calls,
      admission: this.#admission,
      walk: this.#walk,
      ports: this.#ports,
    }, beside((owner) => owner.#buffered));
    this.#streamed = new StreamedResponse({
      directory: this.#directory,
      eligibility: this.#eligibility,
      transports: this.#transports,
      pins: this.#pins,
      fallback: this.#fallback,
      members: this.#members,
      calls: this.#calls,
      plans: this.#plans,
      admission: this.#admission,
      walk: this.#walk,
      ports: this.#ports,
    }, beside((owner) => owner.#streamed));
  }

  static compile(input: unknown, options: CompileCompiledGroupsOptions, ports: CompiledEnginePorts, foreign?: CompiledForeignMembers): CompiledGroupConfiguration {
    const plan = matchingAdmittedPlan(input, options);
    if (plan !== undefined) return CompiledGroupConfiguration.fromAdmittedPlan(plan, ports, foreign);
    const spliced = CompiledGroupConfiguration.#withForeign(compileGroups(input, options), options, foreign);
    return new CompiledGroupConfiguration(spliced.compilation, ports, spliced.foreign, spliced.unplaced);
  }

  static fromAdmittedPlan(plan: AdmittedCompiledGroupPlan, ports: CompiledEnginePorts, foreign?: CompiledForeignMembers): CompiledGroupConfiguration {
    const admitted = ADMITTED_PLANS.get(plan);
    if (admitted === undefined) throw new CompiledGroupError('compiled admission plan was not built by this engine');
    if (foreign === undefined) return new CompiledGroupConfiguration(admitted.compilation, ports);
    const spliced = CompiledGroupConfiguration.#withForeign(admitted.compilation, plan.createComposition(), foreign);
    return new CompiledGroupConfiguration(spliced.compilation, ports, spliced.foreign, spliced.unplaced);
  }

  static #withForeign(compilation: CompiledGroupCompilation, options: CompileCompiledGroupsOptions, foreign: CompiledForeignMembers | undefined): {
    readonly compilation: CompiledGroupCompilation;
    readonly foreign?: ForeignSide<CompiledGroupConfiguration>;
    readonly unplaced: readonly CompiledUnplacedForeignMembers[];
  } {
    const owner = foreign?.owner === undefined ? undefined : ENGINE_CONFIGURATIONS.get(foreign.owner)?.();
    const { groups, ...spliced } = placeForeignMembers(compilation, options, foreign, owner === undefined ? undefined : owner.#directory);
    return { ...spliced, ...(owner === undefined || groups.size === 0 ? {} : { foreign: { owner, tenantId: owner.#directory.identity.tenantId, groups } }) };
  }

  /** Read-only identity of the exact sealed root admitted by this configuration. */
  configurationIdentity(): CompiledConfigurationIdentity { return this.#directory.identity; }

  unplacedForeignMembers(): readonly CompiledUnplacedForeignMembers[] { return this.#directory.unplacedForeignMembers(); }

  unavailableRouter(address: Parameters<typeof addressKey>[0]): string | undefined { return this.#directory.unavailableRouter(address); }

  /** The target at `address`; given the request, the Group that would serve it. */
  resolve(address: CompiledPublicAddress, request?: CanonicalResponseRequest, scope?: CompiledDiscoveryContext): CompiledPublicTarget {
    return this.#transports.resolve(address, request, scope);
  }

  admittingDeploymentIds(address: CompiledPublicAddress, request: CanonicalResponseRequest, scope?: CompiledDiscoveryContext): readonly string[] {
    return this.#inspection.admittingDeploymentIds(address, request, scope);
  }

  inspectToolRequest(address: CompiledPublicAddress, request: CanonicalResponseRequest, scope: CompiledDiscoveryContext): 'native' | 'translated' | undefined {
    return this.#inspection.inspectToolRequest(address, request, scope);
  }

  readyDeploymentIds(credentialScope?: string): readonly string[] {
    return this.#inventory.readyDeploymentIds(credentialScope);
  }

  inspectModelGroup(input: ModelGroupReadinessInput): ModelGroupReadiness {
    return this.#inventory.inspectModelGroup(input);
  }

  submitBatch(
    address: CompiledPublicAddress,
    submission: CompiledBatchSubmission,
    context?: CompiledBatchContext,
  ): Promise<CompiledBatchJob> {
    return this.#batch.submitBatch(address, submission, context);
  }

  reopenBatch(locator: CompiledBatchLocator, context?: CompiledBatchContext): Promise<NativeBatchLifecycle> {
    return this.#batch.reopenBatch(locator, context);
  }

  providerFileAccount(context?: CompiledBatchContext): Promise<CompiledProviderFileAccount> {
    return this.#batch.providerFileAccount(context);
  }

  listed(): readonly CompiledPublicGroup[] {
    return this.#inventory.listed();
  }

  routes(): CompiledRoutes { return this.#directory.routes(); }

  all(scope?: CompiledDiscoveryContext): readonly CompiledGroupInventory[] {
    return this.#inventory.all(scope);
  }

  deploymentProfiles(scope?: CompiledDiscoveryContext): readonly CompiledDeploymentProfile[] {
    return this.#inventory.deploymentProfiles(scope);
  }

  modelGroups(scope?: CompiledDiscoveryContext): readonly CompiledModelGroupInventory[] {
    return this.#inventory.modelGroups(scope);
  }

  respondProjected(target: CompiledPublicTarget, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<CompiledProjectedResponse> {
    return this.#buffered.respondProjected(target, request, context);
  }

  respond(target: CompiledPublicTarget, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<ModelInvocationResult> {
    return this.#buffered.respond(target, request, context);
  }

  countTokens(target: CompiledPublicTarget, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<CompiledInputTokenCount> {
    return this.#counts.countTokens(target, request, context);
  }

  streamProjected(target: CompiledPublicTarget, request: CanonicalResponseRequest, context: CompiledExecutionContext): AsyncGenerator<CompiledProjectedStreamEvent, void, void> {
    return this.#streamed.streamProjected(target, request, context);
  }

  stream(target: CompiledPublicTarget, request: CanonicalResponseRequest, context: CompiledExecutionContext): AsyncGenerator<ModelStreamEvent, void, void> {
    return this.#streamed.stream(target, request, context);
  }
}

export class CompiledGroupEngine {
  readonly #options: CompileCompiledGroupsOptions;
  readonly #ports: CompiledEnginePorts;
  readonly #admittedPlan: AdmittedCompiledGroupPlan | undefined;
  readonly #foreign: CompiledForeignMembers | undefined;
  #configuration: CompiledGroupConfiguration;

  constructor(input: unknown, options: CompileCompiledGroupsOptions, ports: CompiledEnginePorts, foreign?: CompiledForeignMembers) {
    this.#admittedPlan = matchingAdmittedPlan(input, options);
    this.#options = snapshotCompileOptions(options);
    this.#ports = snapshotPorts(ports);
    this.#foreign = foreign === undefined ? undefined : Object.freeze({
      ...(foreign.owner === undefined ? {} : { owner: foreign.owner }),
      routers: deepFreeze(structuredClone(foreign.routers)),
    });
    this.#configuration = this.#admittedPlan === undefined
      ? CompiledGroupConfiguration.compile(input, this.#options, this.#ports, this.#foreign)
      : CompiledGroupConfiguration.fromAdmittedPlan(this.#admittedPlan, this.#ports, this.#foreign);
    ENGINE_CONFIGURATIONS.set(this, () => this.#configuration);
  }

  replace(input: unknown): void {
    const next = this.#admittedPlan !== undefined && input === this.#admittedPlan.input
      ? CompiledGroupConfiguration.fromAdmittedPlan(this.#admittedPlan, this.#ports, this.#foreign)
      : CompiledGroupConfiguration.compile(input, this.#options, this.#ports, this.#foreign);
    this.#configuration = next;
  }

  resolve(address: CompiledPublicAddress, request?: CanonicalResponseRequest, scope?: CompiledDiscoveryContext): CompiledPublicTarget {
    return this.#configuration.resolve(address, request, scope);
  }

  inspectToolRequest(address: CompiledPublicAddress, request: CanonicalResponseRequest, scope: CompiledDiscoveryContext) {
    return this.#configuration.inspectToolRequest(address, request, scope);
  }

  admittingDeploymentIds(address: CompiledPublicAddress, request: CanonicalResponseRequest, scope?: CompiledDiscoveryContext): readonly string[] {
    return this.#configuration.admittingDeploymentIds(address, request, scope);
  }

  modelGroups(scope?: CompiledDiscoveryContext): readonly CompiledModelGroupInventory[] {
    return this.#configuration.modelGroups(scope);
  }

  unavailableRouter(address: Parameters<typeof addressKey>[0]): string | undefined { return this.#configuration.unavailableRouter(address); }

  unplacedForeignMembers(): readonly CompiledUnplacedForeignMembers[] { return this.#configuration.unplacedForeignMembers(); }

  inspectModelGroup(input: ModelGroupReadinessInput): ModelGroupReadiness {
    return this.#configuration.inspectModelGroup(input);
  }

  listed(): readonly CompiledPublicGroup[] {
    return this.#configuration.listed();
  }

  routes(): CompiledRoutes {
    return this.#configuration.routes();
  }

  all(scope?: CompiledDiscoveryContext): readonly CompiledGroupInventory[] {
    return this.#configuration.all(scope);
  }

  deploymentProfiles(scope?: CompiledDiscoveryContext): readonly CompiledDeploymentProfile[] {
    return this.#configuration.deploymentProfiles(scope);
  }

  readyDeploymentIds(credentialScope?: string): readonly string[] {
    return this.#configuration.readyDeploymentIds(credentialScope);
  }

  configurationIdentity(): CompiledConfigurationIdentity {
    return this.#configuration.configurationIdentity();
  }

  respond(address: CompiledPublicAddress, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<ModelInvocationResult> {
    return callerErrors(this.#configuration.respond(this.resolve(address), request, context));
  }

  respondProjected(address: CompiledPublicAddress, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<CompiledProjectedResponse> {
    return callerErrors(this.#configuration.respondProjected(this.resolve(address), request, context));
  }

  countTokens(address: CompiledPublicAddress, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<CompiledInputTokenCount> {
    return callerErrors(this.#configuration.countTokens(this.resolve(address), request, context));
  }

  submitBatch(address: CompiledPublicAddress, submission: CompiledBatchSubmission, context?: CompiledBatchContext): Promise<CompiledBatchJob> {
    return this.#configuration.submitBatch(address, submission, context);
  }

  reopenBatch(locator: CompiledBatchLocator, context?: CompiledBatchContext): Promise<NativeBatchLifecycle> {
    return this.#configuration.reopenBatch(locator, context);
  }

  providerFileAccount(context?: CompiledBatchContext): Promise<CompiledProviderFileAccount> {
    return this.#configuration.providerFileAccount(context);
  }

  stream(address: CompiledPublicAddress, request: CanonicalResponseRequest, context: CompiledExecutionContext): AsyncGenerator<ModelStreamEvent, void, void> {
    return callerStreamErrors(this.#configuration.stream(this.resolve(address), request, context));
  }

  streamProjected(address: CompiledPublicAddress, request: CanonicalResponseRequest, context: CompiledExecutionContext): AsyncGenerator<CompiledProjectedStreamEvent, void, void> {
    return callerStreamErrors(this.#configuration.streamProjected(this.resolve(address), request, context));
  }
}
