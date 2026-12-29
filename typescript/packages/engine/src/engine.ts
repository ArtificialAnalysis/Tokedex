import {
  CompiledGroupEngine,
} from './compiled-group-engine.js';
import type {
  CompileCompiledGroupsOptions,
} from './loading/group-loading.js';
import {
  bindEngineFacade,
  type CompiledConfigurationIdentity,
  type CompiledPublicGroup,
  type CompiledPublicTarget,
  type CompiledInputTokenCount,
} from './groups/approved-groups.js';
import type {
  CompiledForeignMembers,
  CompiledUnplacedForeignMembers,
  CompiledGroupInventory,
  CompiledDeploymentProfile,
  CompiledRoutes,
  CompiledModelGroupInventory,
  ModelGroupReadiness,
  ModelGroupReadinessInput,
} from './host/inventory-types.js';
import type { CompiledEnginePorts } from './host/engine-ports.js';
import type {
  CompiledExecutionContext,
  CompiledDiscoveryContext,
  CompiledPublicAddress,
  CompiledProjectedStreamEvent,
  CompiledProjectedResponse,
  CompiledBatchContext,
} from './host/execution-context.js';
import type { CompiledBatchJob, CompiledBatchLocator, CompiledBatchSubmission } from './batch/native-batch.js';
import type { NativeBatchLifecycle } from './batch/native-batch-wire.js';
import type { CompiledProviderFileAccount } from './files/provider-file-account.js';
import type { CanonicalResponseRequest, ModelInvocationResult, ModelStreamEvent } from '@tokedex/core/ir';

export const DEFAULT_CONTINUATION_TTL_MS = 24 * 60 * 60_000;

export interface CompiledEngineOptions {
  readonly mode: 'compiled';
  readonly compiled: {
    readonly input: unknown;
    readonly composition: CompileCompiledGroupsOptions;
    /** Fixed trusted embedder ports; request calls cannot replace execution machinery. */
    readonly ports: CompiledEnginePorts;
    /** Members another engine owns, joined to this configuration's own authored routers. */
    readonly foreignMembers?: CompiledForeignMembers;
  };
}

export interface CompiledEngine {
  readonly mode: 'compiled';
  /** Search translation needed by any eligible member, or undefined when none admits the tools. */
  inspectToolRequest: CompiledGroupEngine['inspectToolRequest'];
  /** Given the request, the Group that would serve it, which a capability route may change. */
  resolve(address: CompiledPublicAddress, request?: CanonicalResponseRequest, scope?: CompiledDiscoveryContext): CompiledPublicTarget;
  /**
   * Read-only: the DeploymentGroup members whose own bindings admit a
   * request, before health checks. With a scope, also require caller access
   * and ready credentials. Dispatches nothing.
   */
  admittingDeploymentIds(address: CompiledPublicAddress, request: CanonicalResponseRequest, scope?: CompiledDiscoveryContext): readonly string[];
  /**
   * A management-safe inventory of every admitted Group, including disabled
   * and unlisted entries.  These are data snapshots, never executable Group
   * handles; `resolve` remains the only execution-admission path. Public
   * discovery supplies its caller's scope to judge availability.
   */
  all(scope?: CompiledDiscoveryContext): readonly CompiledGroupInventory[];
  /** Every deployment an admitted Group reaches, with its listing facts and readiness for `scope`. */
  deploymentProfiles(scope?: CompiledDiscoveryContext): readonly CompiledDeploymentProfile[];
  /** Admitted route authority without reading credentials or endpoint slots. */
  routes(): CompiledRoutes;
  /** A management-safe inventory of every admitted ModelGroup dialect, optionally with caller-scoped availability. */
  modelGroups(scope?: CompiledDiscoveryContext): readonly CompiledModelGroupInventory[];
  unavailableRouter(address: CompiledPublicAddress): string | undefined;
  /** Foreign members offered a router dialect this engine serves without them, each with its reason. */
  unplacedForeignMembers(): readonly CompiledUnplacedForeignMembers[];
  /** Management-only local readiness and baseline pick, under authored provider limits. */
  inspectModelGroup(input: ModelGroupReadinessInput): ModelGroupReadiness;
  /**
   * Sorted, distinct deployment ids of every admitted Group's members whose
   * endpoint configuration and credentials are ready now, by the predicate
   * routing uses, with no caller exclusion. With a credential scope (a
   * workspace), only the keys that scope may use count. Dispatches nothing.
   */
  readyDeploymentIds(credentialScope?: string): readonly string[];
  /** Immutable root authority for this admitted configuration, including empty inventories. */
  configurationIdentity(): CompiledConfigurationIdentity;
  listed(): readonly CompiledPublicGroup[];
  respond(address: CompiledPublicAddress, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<ModelInvocationResult>;
  respondProjected(address: CompiledPublicAddress, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<CompiledProjectedResponse>;
  /**
   * Input tokens the Group's first eligible deployment would be sent; nothing
   * is generated. A ModelGroup counts against its first admissible candidate
   * in authored order, whose tokenizer may differ from the model that serves.
   */
  countTokens(address: CompiledPublicAddress, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<CompiledInputTokenCount>;
  /** Submit one native job to an admitted deployment and keep its lifecycle on that deployment. */
  submitBatch(address: CompiledPublicAddress, submission: CompiledBatchSubmission, context?: CompiledBatchContext): Promise<CompiledBatchJob>;
  /** Reopen a trusted locator after revalidating its compiled deployment and credential binding. */
  reopenBatch(locator: CompiledBatchLocator, context?: CompiledBatchContext): Promise<NativeBatchLifecycle>;
  /** The one account a caller keeps Gemini Files in, with its signed file-store sender; refused when there is none or more than one. */
  providerFileAccount(context?: CompiledBatchContext): Promise<CompiledProviderFileAccount>;
  stream(address: CompiledPublicAddress, request: CanonicalResponseRequest, context: CompiledExecutionContext): AsyncGenerator<ModelStreamEvent, void, void>;
  /** Exact trusted public projection packets for a compiled stream. */
  streamProjected(address: CompiledPublicAddress, request: CanonicalResponseRequest, context: CompiledExecutionContext): AsyncGenerator<CompiledProjectedStreamEvent, void, void>;
  replace(input: unknown): void;
}

export function createEngine(options: CompiledEngineOptions): CompiledEngine {
  const compiled = new CompiledGroupEngine(options.compiled.input, options.compiled.composition, options.compiled.ports, options.compiled.foreignMembers);
  const facade: CompiledEngine = {
    mode: 'compiled',
    resolve: (address, request, scope) => compiled.resolve(address, request, scope),
    inspectToolRequest: (address, request, scope) => compiled.inspectToolRequest(address, request, scope),
    admittingDeploymentIds: (address, request, scope) => compiled.admittingDeploymentIds(address, request, scope),
    all: (scope) => compiled.all(scope),
    deploymentProfiles: (scope) => compiled.deploymentProfiles(scope),
    routes: () => compiled.routes(),
    modelGroups: (scope) => compiled.modelGroups(scope),
    unavailableRouter: (address) => compiled.unavailableRouter(address),
    unplacedForeignMembers: () => compiled.unplacedForeignMembers(),
    inspectModelGroup: (input) => compiled.inspectModelGroup(input),
    readyDeploymentIds: (credentialScope) => compiled.readyDeploymentIds(credentialScope),
    configurationIdentity: () => compiled.configurationIdentity(),
    listed: () => compiled.listed(),
    respond: (address, request, context) => compiled.respond(address, request, context),
    respondProjected: (address, request, context) => compiled.respondProjected(address, request, context),
    countTokens: (address, request, context) => compiled.countTokens(address, request, context),
    submitBatch: (address, submission, context) => compiled.submitBatch(address, submission, context),
    reopenBatch: (locator, context) => compiled.reopenBatch(locator, context),
    providerFileAccount: (context) => compiled.providerFileAccount(context),
    stream: (address, request, context) => compiled.stream(address, request, context),
    streamProjected: (address, request, context) => compiled.streamProjected(address, request, context),
    replace: (input) => compiled.replace(input),
  };
  bindEngineFacade(facade, compiled);
  return facade;
}
