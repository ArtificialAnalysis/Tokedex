// The gateway and SDK inventories use the same catalogue-based path
// definition. A request budget bounds retries, never the available pool.
import { deploymentOperation, memberSlice } from '@tokedex/provider-configuration/group-operations';

export function effortResolver(domains) {
  function admittedEfforts(group, member) {
    const operation = deploymentOperation(member);
    const values = (op) =>
      op.effectiveBehaviorBindings.flatMap((b) =>
        b.parameterBindings
          .filter((p) => p.parameterId === 'reasoning.effort')
          .flatMap((p) => domains.get(p.parameterDomainId)?.values ?? []),
      );
    const bound = values(operation);
    const admitted = values(memberSlice(group, member)).filter((v) => bound.includes(v));
    if (operation.providerDialectId !== 'anthropic.messages') return admitted;
    // The binary thinking switch on Messages is separate from its effort levels.
    const off =
      member.native?.messagesWire?.disabledThinking === 'accepted' && group.capabilities.includes('reasoning.control');
    return [...(off ? ['none'] : []), ...admitted.filter((v) => v !== 'none')];
  }
  return admittedEfforts;
}

export function routeEfforts(t) {
  const efforts = new Set(t.pool.flatMap((g) => g.efforts));
  // Medium has its own baseline. Messages uses a separate request for
  // disabled thinking and has no minimal setting.
  efforts.delete('medium');
  if (t.api === 'messages') {
    efforts.delete('none');
    efforts.delete('minimal');
  }
  return ['omitted', ...[...efforts].sort()];
}

// An address can rank a group because one sibling offers the scored
// effort. Remove the other credentials and check the isolated deployment
// against the same score thresholds, retaining negative probes explicitly.
export function routeMembers(t, mode, effort, eligible, ranking) {
  const unavailable = new Set(), disabledOnly = new Set();
  // Keep a negative probe for each isolated member when a mixed Group
  // has no qualifying score for the native Messages default.
  if (t.api === 'messages' && effort === 'omitted') {
    for (const { group, members } of t.pool) {
      if (group.operations.length > 1 && group.operations.some((op) => op.providerDialectId === 'anthropic.messages')
          && !eligible.some((g) => g.name === group.publicModelId)) {
        for (const member of members) unavailable.add(member);
      }
    }
  }
  // A provider held out of a router still serves its named Group. Keep an
  // isolated refusal for it, and never expect it as a fallback destination.
  const limits = new Map(t.router.models?.map(({ modelId, providers }) => [modelId, providers]));
  const ordered = eligible.flatMap((g) => g.members.filter((member) => {
    const providers = limits.get(member.modelId);
    if (providers && !providers.includes(member.providerId)) {
      unavailable.add(member);
      return false;
    }
    if (!effort) return true;
    const candidate = t.pool.find((p) => p.members.includes(member));
    const supported = candidate.memberEfforts.get(member);
    if (effort === 'omitted') {
      const isolated = { ...t, pool: [{ ...candidate, members: [member], efforts: supported }] };
      if (ranking(isolated, mode, 'omitted', false).eligible.length) return true;
      // An omitted request can use the disabled score only when all
      // ready candidates qualify exclusively with thinking off.
      if (ranking(isolated, mode, 'none', false).eligible.length)
        disabledOnly.add(member);
      else unavailable.add(member);
      return false;
    }
    if (effort === 'none' && !supported.includes('none')) return false;
    if (g.effort !== 'provider default' && !supported.includes(effort)) return false;
    return !(t.api === 'messages' && mode === 'strict' && member.native?.messagesWire?.adaptiveThinking === 'absent');
  }));
  const off = disabledOnly.size
    ? ranking(t, mode, 'none').eligible.flatMap(g => g.members.filter(d => disabledOnly.has(d)))
    : [];
  return { ordered, unavailable, pools: off.length ? [ordered, off] : [ordered] };
}

const mayRetry = (classes) => classes?.includes('provider-unavailable') ?? true;

export function attemptLimit(t, ordered) {
  const dialect = t.router.clientDialects.find((c) => c.clientDialectId === t.pool[0]?.group.clientDialectId);
  return Math.min(t.router.maxRequestNativeAttempts, dialect?.totalNativeAttemptCeiling ?? Infinity, ordered.length);
}

const deployment = (d) => d.deploymentId ?? d.id;
// The router's attempt ceiling and each model group's independent budget
// both apply. Reserve a slot for the destination before choosing earlier
// members, including when several deployments cover the same model.
export function predecessors(ordered, groupOf, member, depth, preferred, router, effort) {
  const before = ordered.slice(0, ordered.indexOf(member));
  const used = new Map([[groupOf.get(member), 1]]);
  const selected = new Set();
  for (const accepted of [true, false]) {
    // Different members of the same group may rank at different
    // efforts when isolated. Prefer the earliest other groups for
    // omission so a sibling cannot change the requested ranking.
    const candidates = effort === 'omitted'
      ? before.toSorted((a, b) => Number(groupOf.get(a) === groupOf.get(member)) - Number(groupOf.get(b) === groupOf.get(member)))
      : before.toReversed();
    for (const d of candidates) {
      if (selected.size === depth) break;
      const group = groupOf.get(d);
      if ((preferred?.has(deployment(d)) ?? true) !== accepted) continue;
      if (!used.has(group) && !mayRetry(router?.fallbackEligibleFailureClasses)) continue;
      if (used.has(group) && !mayRetry(group.routing.withinGroupRetryableFailureClasses)) continue;
      if ((used.get(group) ?? 0) >= group.routing.maxTotalNativeAttempts) continue;
      used.set(group, (used.get(group) ?? 0) + 1);
      selected.add(d);
    }
  }
  return before.filter((d) => selected.has(d));
}
