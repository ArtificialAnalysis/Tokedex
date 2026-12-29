import {
  addressKey, APPROVED_GROUPS, APPROVED_MODEL_GROUPS, approvalOf, type ApprovedModelGroup, type CompiledConfigurationIdentity,
  type CompiledPublicGroup, type CompiledPublicModelGroup, type CompiledPublicTarget,
} from '../groups/approved-groups.js';
import { assertProviderConfinement } from '../groups/provider-limits.js';
import type { CredentialContext } from '../credentials/call-context.js';
import { groupRoute, hasQualifyingMember, modelGroupRoute } from '../admission/client-profiles.js';
import { CompiledGroupError, CompiledModelUnavailableError, CompiledProviderConfinementError } from '../groups/compiled-group-errors.js';
import type { CompiledPublicAddress } from '../host/execution-context.js';
import type { CompiledGroupCompilation } from './group-loading.js';
import type { CompiledRoutes, CompiledUnplacedForeignMembers } from '../host/inventory-types.js';
import { Owners, type ForeignSide } from '../groups/owners.js';

/** The Groups and routers one configuration admitted, and which of them a request may reach. */
export class GroupDirectory {
  readonly identity: CompiledConfigurationIdentity;
  readonly modelGroups: readonly CompiledPublicModelGroup[];
  readonly owners: Owners<GroupDirectory>;
  readonly #byAddress: ReadonlyMap<string, CompiledPublicTarget>;
  readonly #byId: ReadonlyMap<string, CompiledPublicGroup>;
  readonly #unavailableRouters: ReadonlyMap<string, string> | undefined;
  readonly #unplaced: readonly CompiledUnplacedForeignMembers[];

  constructor(compilation: CompiledGroupCompilation, foreign: ForeignSide<GroupDirectory> | undefined, unplaced: readonly CompiledUnplacedForeignMembers[]) {
    this.identity = compilation.identity;
    this.modelGroups = compilation.modelGroups;
    this.owners = new Owners(this, foreign);
    this.#byAddress = compilation.byAddress;
    this.#byId = compilation.byId;
    this.#unavailableRouters = compilation.unavailableRouters;
    this.#unplaced = unplaced;
  }

  /** This configuration's own Groups. A router's foreign candidates are not among them. */
  groups(): readonly CompiledPublicGroup[] { return [...this.#byId.values()]; }

  group(groupId: string): CompiledPublicGroup | undefined { return this.#byId.get(groupId); }

  /** A Group on the same side as `root`. */
  groupBeside(root: CompiledPublicGroup, groupId: string): CompiledPublicGroup | undefined { return this.owners.ofGroup(root).group(groupId); }

  targets(): readonly CompiledPublicTarget[] { return [...this.#byAddress.values()]; }

  target(address: CompiledPublicAddress): CompiledPublicTarget | undefined { return this.#byAddress.get(addressKey(address)); }

  candidateGroup(groupId: string): CompiledPublicGroup | undefined {
    return this.#byId.get(groupId) ?? this.owners.foreignGroups().find((group) => group.group.groupId === groupId);
  }

  unplacedForeignMembers(): readonly CompiledUnplacedForeignMembers[] { return this.#unplaced; }

  unavailableRouter(address: Parameters<typeof addressKey>[0]): string | undefined { return this.#unavailableRouters?.get(addressKey(address)); }

  routes(): CompiledRoutes {
    return Object.freeze({
      groups: Object.freeze(this.groups().map((group) => groupRoute(group))),
      modelGroups: Object.freeze(this.modelGroups.map((handle) => modelGroupRoute(handle, APPROVED_MODEL_GROUPS.get(handle)!))),
    });
  }

  admittedModelGroup(handle: CompiledPublicModelGroup, context?: CredentialContext): ApprovedModelGroup {
    const approved = APPROVED_MODEL_GROUPS.get(handle);
    if (approved === undefined || this.target(handle) !== handle) {
      throw new CompiledGroupError('execution requires a ModelGroup admitted by this compiled configuration');
    }
    if (!handle.enabled) throw new CompiledModelUnavailableError(`ModelGroup ${handle.modelGroupId} is disabled`);
    if (approved.providerConfined) {
      // Retain the actual first blocking trusted source before naming the authored router limit.
      assertProviderConfinement(context, approved.dialect.candidates.flatMap((candidate) => approvalOf(this.candidateGroup(candidate.groupId)!).members
        .map((member) => member.binding.deployment)));
      throw new CompiledProviderConfinementError(`router ${handle.publicModelId} provider limit`);
    }
    if (!hasQualifyingMember(approved)) throw new CompiledModelUnavailableError(`ModelGroup ${handle.modelGroupId} has no qualifying member`);
    return approved;
  }

  admitted(group: CompiledPublicGroup): CompiledPublicGroup {
    const admitted = this.#byId.get(group.group.groupId);
    const root = admitted === group ? admitted : undefined;
    if (root === undefined || APPROVED_GROUPS.get(root) === undefined) {
      throw new CompiledGroupError('execution requires a Group admitted by this compiled configuration');
    }
    // A handle returned by discovery is not an execution grant: state can be
    // replaced between listing and use, and disabled Groups always fail here.
    if (!root.group.enabled) throw new CompiledModelUnavailableError(`Group ${root.group.groupId} is disabled`);
    return root;
  }

  reachableFrom(root: CompiledPublicGroup, targetGroupId: string): boolean {
    const owner = this.owners.ofGroup(root);
    if (owner !== this) return owner.reachableFrom(root, targetGroupId);
    const pending = [root.group.groupId];
    const visited = new Set<string>();
    while (pending.length > 0) {
      const groupId = pending.pop()!;
      if (groupId === targetGroupId) return true;
      if (visited.has(groupId)) continue;
      visited.add(groupId);
      const current = this.#byId.get(groupId);
      if (current === undefined || !current.group.enabled) continue;
      for (const rule of current.group.routing.fallbackRules) pending.push(...rule.fallbackGroupIds);
    }
    return false;
  }

  /** The Groups a candidate can serve through: itself and its same-model fallbacks. */
  reachableGroups(root: CompiledPublicGroup): readonly CompiledPublicGroup[] {
    const owner = this.owners.ofGroup(root);
    if (owner !== this) return owner.reachableGroups(root);
    const reached: CompiledPublicGroup[] = [];
    const pending = [root.group.groupId];
    const visited = new Set<string>();
    while (pending.length > 0) {
      const groupId = pending.pop()!;
      if (visited.has(groupId)) continue;
      visited.add(groupId);
      const current = this.#byId.get(groupId);
      if (current === undefined || !current.group.enabled) continue;
      reached.push(current);
      for (const rule of current.group.routing.fallbackRules) pending.push(...rule.fallbackGroupIds);
    }
    return reached;
  }
}
