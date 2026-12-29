import { requestedRegistryCapability } from '../contracts/tool-families.js';
import { ResponseContinuationKeyError } from '../continuation/response-store-limits.js';
import { hasPublicToolReplayHandles, publicToolReplayRecordAuthority } from '../continuation/public-tool-replay.js';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import { CompiledModelUnavailableError, admissionRefusal } from '../groups/compiled-group-errors.js';
import type { CompiledEnginePorts } from '../host/engine-ports.js';
import type { CompiledPublicAddress, CompiledExecutionContext, CompiledDiscoveryContext } from '../host/execution-context.js';
import type { CredentialContext } from '../credentials/call-context.js';
import { type CompiledPublicGroup, CompiledPublicModelGroup, type CompiledPublicTarget, approvalOf } from '../groups/approved-groups.js';
import { requestsGeminiBuiltIn } from '../admission/hosted-search.js';
import { refusingRequestCapabilities } from '../admission/request-state.js';
import type { MemberEligibility } from '../admission/member-eligibility.js';
import type { GroupDirectory } from '../loading/group-directory.js';

/** Which of the Groups that serve one model on one interface takes a request. */
export class TransportSelection {
  readonly #directory: GroupDirectory;
  readonly #eligibility: MemberEligibility;
  readonly #ports: Pick<CompiledEnginePorts, 'now'>;

  constructor(directory: GroupDirectory, eligibility: MemberEligibility, ports: Pick<CompiledEnginePorts, 'now'>) {
    this.#directory = directory;
    this.#eligibility = eligibility;
    this.#ports = ports;
  }

  /** The target at `address`; given the request, the Group that would serve it (see `#routed`). */
  resolve(address: CompiledPublicAddress, request?: CanonicalResponseRequest, scope?: CompiledDiscoveryContext): CompiledPublicTarget {
    const target = this.#directory.target(address);
    if (target === undefined) throw new CompiledModelUnavailableError('public address is missing, stale, or does not match this dialect');
    if (target instanceof CompiledPublicModelGroup) {
      if (!target.enabled) throw new CompiledModelUnavailableError(`ModelGroup ${target.modelGroupId} is disabled`);
      return target;
    }
    if (!target.group.enabled) throw new CompiledModelUnavailableError(`Group ${target.group.groupId} is disabled`);
    if (request === undefined) return target;
    this.#eligibility.assertSearchOrigin([target], request, scope ?? {});
    return this.#routed(this.availableTransport(target, scope, request), request);
  }

  /**
   * The Group that serves a request addressed to `group`. A request needing an
   * input no member of `group` reads, such as a PDF on a Chat Completions
   * route, goes to the Group its capability route names: the same model on
   * the same interface, through a native API that reads it. Any other request,
   * and one whose route is disabled, stays with `group`, which then refuses
   * what it cannot read. `group` is admitted first, so a stale or disabled
   * handle cannot reach its route.
   */
  #routed(group: CompiledPublicGroup, request: CanonicalResponseRequest): CompiledPublicGroup {
    const source = this.#directory.admitted(group);
    const routes = source.group.routing.capabilityRoutes;
    if (routes === undefined) return source;
    const contracts = approvalOf(source).behaviorContracts;
    const missing = source.group.operations.map((slice) => {
      const served = new Set(slice.effectiveBehaviorBindings.map((binding) => contracts.get(binding.behaviorContractId)?.capabilityId));
      return refusingRequestCapabilities(request, slice.providerDialectId).flatMap(([capabilityId]) => served.has(capabilityId) ? [] : [capabilityId]);
    });
    if (missing.some((capabilityIds) => capabilityIds.length === 0)) return source;
    for (const capabilityId of new Set(missing.flat())) {
      const route = routes.find((candidate) => candidate.capabilityId === capabilityId);
      const target = route === undefined ? undefined : this.#directory.group(route.groupId);
      if (target !== undefined && target.group.enabled) return target;
    }
    return source;
  }

  /** Select a transport before a first dispatch. An upstream error never changes the Group. */
  availableTransport(source: CompiledPublicGroup, context?: CredentialContext, request?: CanonicalResponseRequest): CompiledPublicGroup {
    const id = source.group.routing.whenUnavailableGroupId;
    if (id === undefined) return source;
    const alternate = this.#directory.group(id);
    if (!alternate?.group.enabled) return source;
    const ready = (group: CompiledPublicGroup, members = approvalOf(group).members) =>
      members.some(({ binding: { deployment } }) => this.#eligibility.discoverable(context, group.tenantId, deployment));
    if (!ready(source)) return ready(alternate) ? alternate : source;
    if (request === undefined || (!requestedRegistryCapability(request, 'tools.web-search') && !requestsGeminiBuiltIn(request, 'googleSearch'))) return source;
    // A key on a search-incapable transport must not hide another transport
    // of the same named model. Retain the first that admits the whole turn,
    // including the caller's fidelity policy, and keep its refusal if neither can.
    const canServe = (group: CompiledPublicGroup) => {
      try {
        return ready(group, this.#eligibility.capableMembers(group, this.#eligibility.preparedRequest(group, request)));
      } catch (error) {
        if (!admissionRefusal(error)) throw error;
        return false;
      }
    };
    return !canServe(this.#routed(source, request)) && canServe(alternate) ? alternate : source;
  }

  async servingTransport(handle: CompiledPublicGroup, request: CanonicalResponseRequest, context: CompiledExecutionContext): Promise<CompiledPublicGroup> {
    const source = this.#directory.admitted(handle);
    this.#eligibility.assertSearchOrigin([source], request, context);
    const alternate = source.group.routing.whenUnavailableGroupId;
    if (alternate === undefined) return this.#routed(source, request);
    // Stored turns and public tool calls retain the transport that issued them, even if another key becomes ready.
    const storage = context.publicToolReplayStorage;
    const custody = storage !== undefined && hasPublicToolReplayHandles(request.input)
      ? await publicToolReplayRecordAuthority(context.ownerKey, request.input, storage.store, this.#ports.now ?? storage.now)
      : undefined;
    const pin = context.requiredServingReceipt?.root.groupId ?? custody?.groupId;
    if (pin !== undefined) {
      if ((custody !== undefined && (custody.modelGroupId !== undefined || custody.groupId !== pin))
        || (pin !== source.group.groupId && pin !== alternate)) throw new ResponseContinuationKeyError('Stored turn belongs to another Group.');
      // Receipt validation and custody restoration check the full authority and credential on that transport.
      return this.#directory.admitted(this.#directory.group(pin)!);
    }
    return this.#routed(this.availableTransport(source, context, request), request);
  }
}
