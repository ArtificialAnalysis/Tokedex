import { providerAllowed } from '../contracts/provider-confinement.js';
import type { CompiledDeployment } from '@tokedex/provider-configuration';
import type { HealthSnapshot, HealthTracker } from './health/index.js';
import { keyCoolingRefusal } from './health/key-cooling-refusal.js';
import { type CompiledCredentialCandidate, type CompiledCredentialCandidates, resolveCompiledEndpoint } from '../bindings/compiled-bindings.js';
import { CompiledGroupError } from '../groups/compiled-group-errors.js';
import type { CompiledEnginePorts } from '../host/engine-ports.js';
import { excludesProvider } from '../groups/provider-limits.js';
import { type EnabledCredentialCandidate, snapshotCredentialCandidates, ROTATE_CURSOR_LIMIT } from './credential-candidates.js';
import { REQUEST_CREDENTIALS, type CredentialContext } from './call-context.js';
import type { CompiledPublicGroup } from '../groups/approved-groups.js';
import { type CompiledGroupMember } from '../groups/approved-groups.js';
import { Owners, type ForeignSide } from '../groups/owners.js';
import { keyHealthIds, keyRouteHealth } from './key-health.js';

/** Which keys a call may sign with for a deployment, and in what order it tries them. */
export class KeySelection {
  readonly #owners: Owners<KeySelection>;
  readonly #ports: Pick<CompiledEnginePorts, 'authentication' | 'slotResolver' | 'now'>;
  /** The number of calls that have taken a `rotate` turn in each pool, least recently used first. */
  readonly #rotateCursors = new Map<string, number>();

  constructor(ports: Pick<CompiledEnginePorts, 'authentication' | 'slotResolver' | 'now'>, foreign: ForeignSide<KeySelection> | undefined) {
    this.#ports = ports;
    this.#owners = new Owners(this, foreign);
  }

  /**
   * Whether this call may dispatch to `deployment`: the caller's authority does
   * not exclude its provider, and its endpoint configuration and credentials
   * are ready. Every request-path readiness decision goes through here, and
   * exclusion is checked first, so an excluded provider is never probed.
   * Without a context it is the inventory's credential-only predicate.
   */
  dispatchable(context: CredentialContext | undefined, tenantId: string, deployment: CompiledDeployment): boolean {
    const owner = this.#owners.ofTenant(tenantId);
    if (owner !== this) return owner.dispatchable(context, tenantId, deployment);
    if (excludesProvider(context, deployment) || !providerAllowed(context?.providerConfinement, deployment.providerId)) return false;
    const listing = this.requestCandidates(context, tenantId, deployment);
    if (listing !== undefined) {
      // The host's own readiness answer has no request; this call's keys decide.
      try { resolveCompiledEndpoint({ tenantId, deployment }, this.#ports.slotResolver); } catch { return false; }
      return listing.candidates.some((candidate) => candidate.enabled);
    }
    // Credential availability is a gateway boundary. Fail closed if an
    // untyped/malformed gateway implementation returns a truthy non-boolean
    // (including a Promise) rather than the synchronous boolean contract.
    return this.#ports.authentication.isReady({ tenantId, deployment }) === true;
  }

  /**
   * The keys this call may use for a deployment, listed by the host once per
   * call. Undefined where the host lists none: it has one credential per
   * deployment, inventory has no call to list for, and a provider the call
   * excludes is never asked.
   */
  requestCandidates(context: CredentialContext | undefined, tenantId: string, deployment: CompiledDeployment): CompiledCredentialCandidates | undefined {
    const list = this.#ports.authentication.candidates;
    if (list === undefined || context === undefined || excludesProvider(context, deployment) || !providerAllowed(context.providerConfinement, deployment.providerId)) return undefined;
    const listings = context[REQUEST_CREDENTIALS]?.listings;
    const key = JSON.stringify([tenantId, deployment.deploymentId]);
    const known = listings?.get(key);
    if (known !== undefined) return known;
    const listing = snapshotCredentialCandidates(list({ tenantId, deployment }, context.credentialScope));
    listings?.set(key, listing);
    return listing;
  }

  credentialAffinity(tenantId: string, deployment: CompiledDeployment): boolean | 'require-lease' {
    const owner = this.#owners.ofTenant(tenantId);
    if (owner !== this) return owner.credentialAffinity(tenantId, deployment);
    const policy = this.#ports.authentication.credentialAffinity?.({ tenantId, deployment });
    return policy === 'require-lease' ? policy : policy === true;
  }

  tracksCredentialAffinity(tenantId: string, deployment: CompiledDeployment): boolean {
    return this.credentialAffinity(tenantId, deployment) !== false;
  }

  /** The enabled keys a call has for a deployment, in pool order. Undefined where the host lists no keys. */
  keyOrder(context: CredentialContext, tenantId: string, deployment: CompiledDeployment): readonly EnabledCredentialCandidate[] | undefined {
    const listing = this.requestCandidates(context, tenantId, deployment);
    if (listing === undefined) return undefined;
    const pin = context[REQUEST_CREDENTIALS]?.continuation;
    const enabled = listing.candidates.filter((candidate): candidate is EnabledCredentialCandidate => (
      candidate.enabled && (pin?.candidateId === undefined || pin.candidateId === candidate.candidateId)
    ));
    if (enabled.length === 0) throw new CompiledGroupError(`Deployment ${deployment.deploymentId} has no enabled credential candidate`);
    return enabled;
  }

  /**
   * `keys` in the order an unpinned call tries them. `fill-first` is pool
   * order. `rotate` starts one `usable` key later for each call, and the keys
   * that are not usable follow in pool order: among the workspace's own keys
   * while one is enabled, followed by the keys appended from the global pool,
   * which take turns among themselves only for a call with no usable key of
   * its own. Every enabled key is usable where the host tracks no key health.
   */
  turnOrder(
    context: CredentialContext, tenantId: string, deployment: CompiledDeployment, keys: readonly EnabledCredentialCandidate[],
    usable: (key: EnabledCredentialCandidate) => boolean = () => true,
  ): readonly EnabledCredentialCandidate[] {
    const listing = this.requestCandidates(context, tenantId, deployment);
    if (listing?.strategy !== 'rotate') return keys;
    const { kind, reference } = deployment.credentialResolverRef;
    const own = listing.candidates[0]?.origin === 'workspace' ? listing.candidates.filter((candidate) => candidate.origin === 'workspace') : listing.candidates;
    const turn = (pool: readonly CompiledCredentialCandidate[], take: boolean): readonly EnabledCredentialCandidate[] => {
      const enabled = keys.filter((key) => pool.includes(key));
      if (enabled.length < 2) return enabled;
      // One position per slot and candidate list, shared by every deployment that signs from it.
      const id = JSON.stringify([tenantId, kind, reference, pool.map((candidate) => candidate.candidateId)]);
      const turns = context[REQUEST_CREDENTIALS]?.turns;
      const taken = turns?.get(id);
      if (taken !== undefined) return [...taken.flatMap((candidateId) => enabled.filter((key) => key.candidateId === candidateId)), ...enabled.filter((key) => !taken.includes(key.candidateId))];
      const spread = enabled.filter(usable);
      if (spread.length === 0) return enabled;
      const start = this.#rotateStart(context, id, take) % spread.length;
      const order = [...spread.slice(start), ...spread.slice(0, start), ...enabled.filter((key) => !spread.includes(key))];
      if (take) turns?.set(id, order.map((key) => key.candidateId));
      return order;
    };
    const first = turn(own, true);
    const appended = listing.candidates.slice(own.length);
    return [...first, ...turn(appended, !first.some(usable))];
  }

  /**
   * The position a call starts from in one pool. Taking the turn moves the
   * pool on for the next call; a call takes one turn in a pool however many
   * deployments and Groups it walks. A key move inside a call takes none.
   */
  #rotateStart(context: CredentialContext, pool: string, take: boolean): number {
    const starts = context[REQUEST_CREDENTIALS]?.starts;
    const start = starts?.get(pool) ?? this.#rotateCursors.get(pool) ?? 0;
    if (!take || starts?.has(pool) === true) return start;
    starts?.set(pool, start);
    this.#rotateCursors.delete(pool);
    this.#rotateCursors.set(pool, start + 1);
    if (this.#rotateCursors.size > ROTATE_CURSOR_LIMIT) this.#rotateCursors.delete(this.#rotateCursors.keys().next().value!);
    return start;
  }

  /** A deployment whose credential slot holds several keys, so state its provider holds belongs to one of them. */
  pooled(context: CredentialContext | undefined, tenantId: string, deployment: CompiledDeployment): boolean {
    const owner = this.#owners.ofTenant(tenantId);
    if (owner !== this) return owner.pooled(context, tenantId, deployment);
    return this.requestCandidates(context, tenantId, deployment)?.pooled === true;
  }

  /**
   * The keys of a pooled deployment this call has signed with, in any Group
   * it has walked. Undefined where the slot is not pooled: a deployment with
   * one key is tried again wherever the walk meets it.
   */
  triedKeys(context: CredentialContext, tenantId: string, deployment: CompiledDeployment): Set<string> | undefined {
    const tried = context[REQUEST_CREDENTIALS]?.tried;
    if (tried === undefined || !this.pooled(context, tenantId, deployment)) return undefined;
    const key = JSON.stringify([tenantId, deployment.deploymentId]);
    const known = tried.get(key) ?? new Set<string>();
    tried.set(key, known);
    return known;
  }

  /** Whether the call may still try a deployment it can dispatch to. A pooled one runs out when the call has signed with each of its enabled keys. */
  keyLeft(context: CredentialContext, tenantId: string, deployment: CompiledDeployment): boolean {
    const tried = this.triedKeys(context, tenantId, deployment);
    return tried === undefined || this.requestCandidates(context, tenantId, deployment)!.candidates.some((candidate) => candidate.enabled && !tried.has(candidate.candidateId));
  }

  /** The enabled keys of a pooled deployment the call has not signed with, in pool order, each with its health ids. Undefined where the slot is not pooled. */
  #untriedKeys(context: CredentialContext, tenantId: string, deployment: CompiledDeployment) {
    const tried = this.triedKeys(context, tenantId, deployment);
    return tried === undefined ? undefined : this.keyOrder(context, tenantId, deployment)!
      .filter((key) => !tried.has(key.candidateId)).map((key) => ({ key, ids: keyHealthIds(tenantId, deployment, key) }));
  }

  /**
   * The members an unpinned request may still try once provider key cooling
   * is read. A pooled member whose every key left is cooling, or is another
   * attempt's recovery trial, is not tried. With no member left the request
   * is refused here, without an attempt.
   */
  keyCoolingMembers(group: CompiledPublicGroup, members: readonly CompiledGroupMember[], context: CredentialContext, health: HealthTracker): readonly CompiledGroupMember[] {
    const snapshot = health.snapshot();
    // When the first route stops cooling: each route waits for the later of its two scopes. Undefined once anything but a running key cooldown holds a route back.
    let soonest: number | undefined = Number.POSITIVE_INFINITY;
    const left = members.filter((member) => {
      const keyed = this.#keyHealth(context, group.tenantId, member.binding.deployment, snapshot);
      if (keyed === undefined || !keyed.none) return true;
      soonest = soonest === undefined || keyed.until === undefined ? undefined : Math.min(soonest, keyed.until);
      return false;
    });
    if (left.length === 0) throw keyCoolingRefusal(group.group.publicModelId, `Group ${group.group.groupId}`, soonest === undefined ? undefined : soonest - (this.#ports.now ?? Date.now)());
    return left;
  }

  /**
   * What the keys an unpinned request has left for a pooled deployment say of
   * it, read without claiming anything. `none`: every one is cooling or is
   * another attempt's recovery trial. `until`: when the first stops cooling,
   * each waiting for the later of its two scopes, where a running key
   * cooldown holds every one back. Undefined where the slot is not pooled, or
   * the call has tried every key.
   */
  #keyHealth(context: CredentialContext, tenantId: string, deployment: CompiledDeployment, snapshot: HealthSnapshot): { readonly none: boolean; readonly until: number | undefined } | undefined {
    const routes = this.#untriedKeys(context, tenantId, deployment)?.map(({ ids }) => keyRouteHealth(snapshot, ids));
    if (routes === undefined || routes.length === 0) return undefined;
    return {
      none: routes.every((route) => route.until !== undefined || route.held),
      until: routes.some((route) => route.until === undefined || route.held) ? undefined : Math.min(...routes.map((route) => route.until!)),
    };
  }

  /**
   * One identity per key that could own provider state sent to a deployment,
   * disabled keys included, so two deployments that list different keys are
   * two owners. Where no key is listed the deployment is its own identity.
   */
  keyedIdentities(
    context: CredentialContext, tenantId: string, deployment: CompiledDeployment,
    identity: (deployment: CompiledDeployment, candidateId?: string) => string,
  ): readonly string[] {
    const owner = this.#owners.ofTenant(tenantId);
    // A call that excludes a foreign member's provider reaches none of its keys.
    if (owner !== this) return excludesProvider(context, deployment) ? [] : owner.keyedIdentities(context, tenantId, deployment, identity);
    if (!providerAllowed(context.providerConfinement, deployment.providerId)) return [];
    const candidates = this.requestCandidates(context, tenantId, deployment)?.candidates ?? [];
    return candidates.length === 0 ? [identity(deployment)] : candidates.map((candidate) => identity(deployment, candidate.candidateId));
  }
}
