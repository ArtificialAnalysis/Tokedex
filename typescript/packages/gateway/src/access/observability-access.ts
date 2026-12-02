// What the observability read plane asks the access plane about a request the
// single gate allowed: how far the principal reads, how it may see money,
// what the ids in a report are called now, and whether it may read captured
// text. The read plane is handed these answers rather than importing the
// access plane, so every report is held to the gate's own decision.

import type { Context } from 'hono';
import type { AttributionDirectoryView, AttributionEntityRef } from '@tokedex/gateway-dashboard/observability';
import type { ReadMoney } from '../observability/read-api/attributed.js';
import type { ObservabilityReadAccess } from '../observability/read-api/router.js';
import {
  ORG_SCOPE_ID,
  keyResource,
  principalAllows,
  type AccessKeyRecord,
  type MoneyView,
  type ScopeFilterResult,
  type SpendScope,
  type UserStatus,
} from './contract/index.js';
import { gateDecision } from './control-gate.js';
import type { AccessService } from './service.js';
import { readsUser } from './user-reach.js';
import { describeAttributionId, redactMoney } from './workspaces/index.js';

/** The spend scopes a reach names: the org for an unscoped reader, each workspace and person otherwise. */
function spendScopes(reach: ScopeFilterResult): readonly SpendScope[] {
  if (reach.kind === 'all') return [{ kind: 'org', id: ORG_SCOPE_ID }];
  if (reach.kind === 'none') return [];
  const scopes = new Map<string, SpendScope>();
  for (const filter of reach.filters) {
    for (const id of filter.workspaceIds ?? []) scopes.set(`workspace:${id}`, { kind: 'workspace', id });
    for (const id of filter.userIds ?? []) scopes.set(`user:${id}`, { kind: 'user', id });
  }
  return [...scopes.values()];
}

const HIDDEN: ReadMoney = { mode: 'hidden' };
const ALL: ScopeFilterResult = { kind: 'all' };
const NONE: ScopeFilterResult = { kind: 'none' };

/**
 * One view for a report that sums across scopes. Amounts over several scopes
 * are summed before they are shown, so they are raw only when every scope is,
 * and hidden otherwise.
 */
export function combinedMoney(views: readonly MoneyView[]): ReadMoney {
  return views.length > 0 && views.every((view) => view.mode === 'raw') ? { mode: 'raw' } : HIDDEN;
}

function keyState(record: AccessKeyRecord, nowMs: number): AttributionEntityRef['state'] {
  if (record.status === 'revoked') return 'revoked';
  if (record.status === 'disabled') return 'disabled';
  return record.expiresAt !== null && nowMs >= record.expiresAt ? 'expired' : 'active';
}

const USER_STATE: Readonly<Record<UserStatus, AttributionEntityRef['state']>> = {
  active: 'active',
  disabled: 'disabled',
  // Deprovisioning is terminal, as a revocation is.
  deprovisioned: 'revoked',
};

const DELETED: AttributionEntityRef = { name: null, state: 'deleted' };

export function createObservabilityReadAccess(service: AccessService, now: () => number): ObservabilityReadAccess {
  function reach(c: Context): ScopeFilterResult {
    const decision = gateDecision(c);
    if (decision.listFilter !== null) return decision.listFilter;
    // An install row (the trace list) admits only unscoped authority, so its
    // reader reaches every span and sees money as the org's. Anything else
    // reads nothing rather than everything.
    const guard = decision.row.guard;
    return guard !== undefined && !('byBody' in guard) && guard.resource === 'install' ? ALL : NONE;
  }

  function nameOf(id: string): AttributionEntityRef {
    const named = describeAttributionId(id, service.model().snapshot.workspaces);
    return named === undefined ? DELETED : { name: named.name, state: named.state };
  }

  return {
    reach,
    money(c) {
      const { principal } = gateDecision(c);
      const vs = service.model().snapshot.workspaces;
      const nowMs = now();
      return combinedMoney(spendScopes(reach(c)).map((scope) => redactMoney(principal, scope, vs, nowMs)));
    },
    /**
     * Names only what the reader may read on its own: a person it reads
     * (`users.read` reaching them, or itself), a key it reads, and a person,
     * owner or workspace its reach names. Anything else is left out, so the
     * report shows the id and says nothing of who or what it is, not even
     * whether it is disabled; a person hidden from a workspace's reader stays
     * hidden when their calls land in that workspace's usage.
     */
    directory(c, refs): AttributionDirectoryView {
      const model = service.model();
      const vs = model.snapshot.workspaces;
      const nowMs = now();
      const { principal } = gateDecision(c);
      const scope = reach(c);
      const reaches = (dimension: 'userIds' | 'workspaceIds', id: string) => scope.kind === 'all' || (scope.kind === 'some' && scope.filters.some((filter) => filter[dimension]?.includes(id) === true));
      const reads = (permission: 'inference_keys.read' | 'management_keys.read', record: AccessKeyRecord) => principalAllows(principal, permission, keyResource(record.owner));
      const keys: Record<string, AttributionEntityRef> = {};
      for (const id of refs.keys) {
        const record = model.records.get(id);
        if (record !== undefined) {
          if (reads(record.type === 'management' ? 'management_keys.read' : 'inference_keys.read', record)) keys[id] = { name: record.name, state: keyState(record, nowMs) };
        } else {
          keys[id] = DELETED;
        }
      }
      const users: Record<string, AttributionEntityRef> = {};
      for (const id of refs.users) {
        const user = model.identity.users.get(id);
        if (user !== undefined ? readsUser(principal, user, vs, nowMs) : reaches('userIds', id)) {
          users[id] = user !== undefined ? { name: user.displayName, state: USER_STATE[user.status] } : nameOf(id);
        }
      }
      const workspaces: Record<string, AttributionEntityRef> = {};
      for (const id of refs.workspaces) if (reaches('workspaceIds', id)) workspaces[id] = nameOf(id);
      return { keys, users, workspaces };
    },
    captureAllowed(c) {
      // Captured prompts and responses are install-scope `traces.read`'s alone.
      return principalAllows(gateDecision(c).principal, 'traces.read', {});
    },
  };
}
