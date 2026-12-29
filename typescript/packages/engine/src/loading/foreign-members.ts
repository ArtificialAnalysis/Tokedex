import type { CompiledModelGroup } from '@tokedex/provider-configuration';
import { operatorRoute } from '../groups/operator-route.js';
import { CompiledGroupError } from '../groups/compiled-group-errors.js';
import { APPROVED_MODEL_GROUPS, FOREIGN_MEMBERS, CompiledPublicGroup, CompiledPublicModelGroup } from '../groups/approved-groups.js';
import type { CompiledUnplacedForeignMembers, CompiledForeignMemberStatus, CompiledForeignMembers } from '../host/inventory-types.js';
import { groupContextWindowTokens, groupRoute } from '../admission/client-profiles.js';
import { DETACHED_ROUTER_AUTHORITY } from '../admission/router-continuation.js';
import type { GroupDirectory } from './group-directory.js';
import { type CompileCompiledGroupsOptions, type CompiledGroupCompilation, approveModelGroupRows, indexCompiledGroups } from './group-loading.js';

/**
 * Re-admit the authored routers the host offers foreign members, with each
 * member spliced in at its authored place. A member the owner cannot serve
 * is left out with its reason; the rest of the router is unaffected.
 */
export function placeForeignMembers(compilation: CompiledGroupCompilation, options: CompileCompiledGroupsOptions, foreign: CompiledForeignMembers | undefined, owner: GroupDirectory | undefined): {
  readonly compilation: CompiledGroupCompilation;
  /** The owner's Groups a router took. */
  readonly groups: ReadonlySet<CompiledPublicGroup>;
  readonly unplaced: readonly CompiledUnplacedForeignMembers[];
} {
  const groups = new Set<CompiledPublicGroup>();
  const unplaced: CompiledUnplacedForeignMembers[] = [];
  if (foreign === undefined || foreign.routers.length === 0) return { compilation, groups, unplaced };
  if (foreign.owner !== undefined && owner === undefined) throw new CompiledGroupError('foreign members name an engine this module did not build');
  if (owner !== undefined && owner.identity.tenantId === compilation.identity.tenantId) throw new CompiledGroupError('foreign members must come from another tenant');
  const registry = options.modelGroupStrategies;
  if (registry === undefined) throw new CompiledGroupError('foreign members need the trusted ModelGroup strategies');
  const rows = new Map((compilation.input.modelGroups ?? []).map((row) => [row.modelGroupId, row]));
  const replaced = new Map<CompiledPublicModelGroup, CompiledPublicModelGroup>();
  for (const router of foreign.routers) {
    // Members the host offers a router this configuration cannot re-admit with them are all left out, and say why.
    const unplace = () => unplaced.push(Object.freeze({ modelGroupId: router.modelGroupId, clientDialectId: router.clientDialectId,
      foreignMembers: Object.freeze(router.members.map((member) => Object.freeze({ publicModelId: member.publicModelId, available: false, reason: 'router-unavailable' }))) }));
    const row = rows.get(router.modelGroupId);
    const handle = compilation.modelGroups.find((entry) => entry.modelGroupId === router.modelGroupId && entry.clientDialectId === router.clientDialectId);
    const dialect = row?.clientDialects.find((entry) => entry.clientDialectId === router.clientDialectId);
    // Installed routers are reviewed catalogue authority, so only a router the configuration authors takes foreign members.
    if (row === undefined || handle === undefined || dialect === undefined || DETACHED_ROUTER_AUTHORITY.has(handle) || replaced.has(handle)) {
      unplace();
      continue;
    }
    type Member = (typeof router.members)[number];
    const reasons = new Map<Member, string>();
    const accepted: { readonly member: Member; readonly group: CompiledPublicGroup }[] = [];
    for (const member of [...router.members].sort((left, right) => left.position - right.position)) {
      const target = owner === undefined ? undefined : owner.target({ tenantId: owner.identity.tenantId, clientDialectId: router.clientDialectId, publicModelId: member.publicModelId });
      const modelGroup = target instanceof CompiledPublicModelGroup ? APPROVED_MODEL_GROUPS.get(target) : undefined;
      const targets = target instanceof CompiledPublicGroup ? [target] : modelGroup !== undefined && operatorRoute(modelGroup.modelGroup) ? modelGroup.candidates : [];
      let reason = member.unavailableReason;
      if (reason === undefined) {
        if (owner === undefined) reason = 'owner-unavailable';
        else if (targets.length === 0) reason = 'not-found';
        else if (targets.every((entry) => !entry.group.enabled)) reason = 'disabled';
        // Candidates are found by model and Group id, so neither may repeat.
        else if (targets.some((entry) => compilation.byId.has(entry.group.groupId) || row.models.some((rowMember) => rowMember.modelId === entry.group.canonicalModelId)
          || accepted.some(({ group }) => group === entry || group.group.canonicalModelId === entry.group.canonicalModelId))) reason = 'ambiguous-member';
      }
      if (reason !== undefined) reasons.set(member, reason);
      else for (const group of targets) if (group.group.enabled) accepted.push({ member, group });
    }
    const models = [...row.models];
    const candidates = [...dialect.candidates];
    const placed = new Set<Member>();
    let expanded = 0;
    for (const { member, group } of accepted) {
      const modelId = group.group.canonicalModelId;
      // A skipped member before this one holds no place.
      if (placed.has(member)) expanded += 1;
      placed.add(member);
      const position = member.position - [...reasons.keys()].filter((skipped) => skipped.position < member.position).length + expanded;
      models.splice(Math.min(position, models.length), 0, { modelId, deploymentGroups: [{ clientDialectId: router.clientDialectId, groupId: group.group.groupId }] });
      candidates.splice(Math.min(position, candidates.length), 0, { modelId, groupId: group.group.groupId });
    }
    const groupsById = new Map<string, CompiledPublicGroup>([...compilation.byId, ...accepted.map(({ group }) => [group.group.groupId, group] as const)]);
    const capacity = candidates.reduce((sum, candidate) => sum + (groupsById.get(candidate.groupId)?.group.totalNativeAttemptCeiling ?? 0), 0);
    const windows = accepted.map(({ group }) => groupContextWindowTokens(group));
    const { contextWindowTokens: window, ...shared } = dialect;
    // The sealed budget counts no foreign member, so only the ones accepted here add to it.
    const budget = Math.min(row.maxRequestNativeAttempts + accepted.length, router.maxRequestNativeAttempts ?? Number.MAX_SAFE_INTEGER);
    const spliced: CompiledModelGroup = {
      ...row, models,
      maxRequestNativeAttempts: Math.max(1, Math.min(budget, capacity, row.modelGroupStrategy.maximumNativeAttempts)),
      clientDialects: [{
        ...shared, candidates, totalNativeAttemptCeiling: capacity,
        capabilities: dialect.capabilities.filter((capability) => accepted.every(({ group }) => group.group.capabilities.includes(capability))),
        ...(window !== undefined && windows.every((entry) => entry !== undefined) ? { contextWindowTokens: Math.min(window, ...windows.filter((entry) => entry !== undefined)) } : {}),
      }],
    };
    // A router pinned to its owner's members goes stale when the owner's authority changes.
    const authorityDigest = owner === undefined || accepted.length === 0 ? undefined : `${compilation.input.contentDigest}+${owner.identity.configurationContentDigest}`;
    const readmit = (candidate: CompiledModelGroup, groups: ReadonlyMap<string, CompiledPublicGroup>, foreignGroups?: ReadonlySet<CompiledPublicGroup>, digest?: string) => {
      try { return approveModelGroupRows([candidate], compilation.input, groups, registry, options.modelMetadata, undefined, foreignGroups, digest)[0]; }
      catch (error) { if (error instanceof CompiledGroupError) return undefined; throw error; }
    };
    let next = readmit(spliced, groupsById, new Set(accepted.map(({ group }) => group)), authorityDigest);
    if (next === undefined && accepted.length > 0) {
      // A router that cannot take these members serves without them, and says why.
      for (const { member } of accepted.splice(0)) reasons.set(member, 'incompatible-member');
      next = readmit({ ...row, clientDialects: [dialect] }, compilation.byId);
    }
    const approved = next === undefined ? undefined : APPROVED_MODEL_GROUPS.get(next);
    if (next === undefined || approved === undefined) {
      // The router keeps the handle it was admitted with.
      unplace();
      continue;
    }
    for (const { group } of accepted) groups.add(group);
    const foreignMembers = router.members.map((member): CompiledForeignMemberStatus => {
      const admitted = accepted.find((entry) => entry.member === member && approved.candidates.includes(entry.group))?.group;
      if (admitted !== undefined) return Object.freeze({ publicModelId: member.publicModelId, groupId: admitted.group.groupId, available: true });
      const group = accepted.find((entry) => entry.member === member)?.group;
      if (group === undefined) return Object.freeze({ publicModelId: member.publicModelId, available: false, reason: reasons.get(member) ?? 'not-ranked' });
      const excluded = approved.selection.explanation.members.find((entry) => entry.model === group.group.canonicalModelId);
      return Object.freeze({ publicModelId: member.publicModelId, groupId: group.group.groupId, available: false,
        reason: excluded?.outcome === 'excluded' ? `strategy-${excluded.reason}` : 'not-ranked' });
    });
    FOREIGN_MEMBERS.set(next, Object.freeze({ foreignMembers: Object.freeze(foreignMembers), foreignCandidates: Object.freeze(accepted.map(({ group }) => groupRoute(group))) }));
    replaced.set(handle, next);
  }
  const modelGroups = Object.freeze(compilation.modelGroups.map((handle) => replaced.get(handle) ?? handle));
  return { compilation: Object.freeze({ ...compilation, modelGroups, ...indexCompiledGroups(compilation.groups, modelGroups) }), groups, unplaced: Object.freeze(unplaced) };
}
