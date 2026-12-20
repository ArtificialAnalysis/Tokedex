// The control-plane HTTP surface — a SECOND API beside the `/v1/*` data
// plane. Gated by the standalone root (user management's single gate) and
// intended to bind local-only. Providers, keys and a status endpoint. Every mutation
// runs the shared pure `operations`, then commits through the prepare →
// persist → activate seam (see `commit`): the validateConfig gate runs
// during PREPARE (a failure is a 4xx and changes nothing), the candidate is
// PERSISTED durably, and only then is it ACTIVATED on the running config. So
// a persistence failure never leaves the live gateway ahead of disk.
//
// Designed so the browser dashboard, CLI verbs, and agents-over-HTTP can all
// drive it. Mounted by the standalone server only — never by the embeddable
// data-plane app.

import { verifyMasterKey } from '../auth/master-key.js';
import { acknowledgeCatalogueReport } from '../compiled/catalogue-report.js';
import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { ControlAuditAction, ControlChangedField, ControlEventResource } from '@tokedex/gateway-dashboard/control-events';
import { GatewayError, isGatewayError } from '@tokedex/engine';
import { ExclusiveFileLockTimeoutError } from '@tokedex/credential-envelope-file';
import { parseGatewayBearerAuthorization } from '@tokedex/ports/gateway-credentials';
import { isObject, narrowVirtualKey } from '../config/parse.js';
import { nextStoreState, storeGenerationOf, storeRevisionIdentity, type StoreState } from '../config/store-state.js';
import { CredentialVersionRegressionError, StoreGenerationConflictError, type StoreWriteOptions } from '../config/store.js';
import type { EnvSource } from '@tokedex/engine';
import type { GatewayController } from './controller.js';
import type { CredentialCustody, StagedCredential } from './credential-custody.js';
import type { CompiledGroupManager } from '../compiled/group-authoring.js';
import { AccessApiError } from '../access/contract/errors.js';
import { narrowAdminAddressChanges, type AdminSourceEditPatch, type CompiledAddressManager, type DetachedRouterPlan } from '../compiled/admin-addresses.js';
import { narrowModelToggleChanges } from '../compiled/toggle-changes.js';
import { operatorDeclarationProvider, publicModelIdKey } from '../compiled/operator/declarations.js';
import { isCustomMember, narrowAdminSourceRouting, operatorModelGroupId } from '../compiled/admin-configuration.js';
import type { StrategyTreeError } from '@tokedex/provider-configuration';
import { readStrategyJson } from '../compiled/admin-strategies.js';
import { AdminStrategyValidationError } from '../compiled/admin-intent-errors.js';
import { compiledAdminCapabilities, READ_ONLY_ADMIN_CAPABILITIES } from '../compiled/admin-capabilities.js';
import { customModelMemberIndex, type AdminCustomModelManager, type AdminCustomModelView } from '../compiled/admin-custom-models.js';
import { createCustomModelQualification, type CustomQualificationPorts } from '../compiled/custom-model-qualification.js';
import { gateDecision } from '../access/control-gate.js';
import { coordinatorActorFor } from '../access/coordinator-actor.js';
import { OperatorDeclarationError, type OperatorModelProblem } from '../compiled/operator/declarations.js';
import { AuditDisabledError, AuditUnavailableError, type CoordinatorActor, type MutationCoordinator, type MutationDescriptor } from './mutation-coordinator.js';
import { createControlEventsApp } from './events-api/router.js';
import { internalErrorResponse } from '../http-errors.js';
import { listCredentialBindings } from './credential-bindings.js';
import { assertCredentialValue, assertJsonCredentialWrite, configurationWrites, readProviderSetting, type ConfigurationInput } from './provider-configuration.js';
import {
  CredentialVersionConflictError,
  credentialVersionWriteGuard,
  assertStorableCredentialName,
  removeKey,
  setSealedKey,
  setObservabilityEnabled,
  status,
} from './operations.js';
import { createMutationSerialiser, type MutationSerialiser } from './mutation-serialiser.js';

export const CONTROL_API_VERSION_PREFIX = '/v1';

export interface ControlPlaneDeps {
  readonly controller: GatewayController;
  /** `hmac1:v1:<hex>` — the stored master-key VERIFIER, not the token; the audit principal without user management. */
  readonly masterKeyVerifier: string;
  // Persist the new state durably (the file store in standalone mode). Called
  // only AFTER a successful apply, so an invalid mutation never reaches disk.
  // `options` forwards a write precondition (`StoreWriteOptions.guard`) — the
  // credential routes use it as a compare-and-swap so a stale write is refused
  // at the store instead of silently clobbering a concurrent one.
  persist(state: StoreState, options?: StoreWriteOptions): void | Promise<void>;
  /**
   * Validate and refresh durable authority before a whole-document mutation,
   * and after a conflicting publication, before recomputing the mutation.
   */
  readonly refresh?: () => Promise<void>;
  /**
   * Serializes each complete local mutation transaction. The standalone
   * composition shares this with config replication so a refresh cannot swap a
   * handler between durable persistence and activation.
   */
  readonly mutationSerialiser?: MutationSerialiser;
  // The audited mutation authority. When present, every mutation routes through
  // it (intent→terminal events around the seam). Absent → the seam runs directly
  // (unaudited; embeddable/test fallback). The standalone runtime always injects
  // one.
  readonly coordinator?: MutationCoordinator;
  readonly auditShutdown?: AbortSignal;
  /**
   * BYOK key custody. REQUIRED, and required precisely because the
   * alternative is the defect this closed: an optional custody seam means every
   * caller that forgets it silently writes provider keys in plaintext, which is
   * what `PUT /control/keys/:name` did while the boot banner advertised a KEK
   * file. There is no "unaudited fallback" arm for this the way there is
   * for the coordinator, because an unaudited mutation loses a log entry and an
   * unsealed credential loses the credential.
   *
   * Tests inject a custody built on `InMemoryKeyWrapper` — real envelopes, no
   * files. That is a different KEK, not a different code path.
   */
  readonly custody: CredentialCustody;
  /**
   * The environment the auth root resolves under. Every virtual key this
   * plane MINTS is keyed by the verifier root this env names, so it must be
   * the same env the data plane authenticates with; `GET /keys` also reports
   * where each credential binding comes from against it. The standalone
   * runtime passes its `baseEnv` to the controller, to this plane and to the
   * gate in front of it.
   */
  readonly env: EnvSource;
  /** The key references the deployer's provider key pools serve, so the key list counts a pool as a key. */
  readonly pooledReferences?: ReadonlySet<string>;
  /** Present only for the gateway; legacy controls remain unchanged. */
  readonly compiledGroups?: CompiledGroupManager;
  /** Present only where the gateway keeps admin intent. */
  readonly compiledAddresses?: CompiledAddressManager;
  /** Present only for the gateway: operator-declared (unreviewed) models. */
  readonly customModels?: AdminCustomModelManager;
  /** Single-writer only; absent on shared stores and read-only hosts. */
  readonly qualification?: CustomQualificationPorts;
  /** Operator log for failures whose recovery detail must stay out of HTTP responses. Defaults to `console.warn`. */
  readonly warn?: (message: string) => void;
  /**
   * User management, present in store mode. The single gate on
   * the standalone root has then authorized every request before it arrives
   * here. The foundation's routes are mounted at `/v1`, new legacy virtual
   * keys are refused, and every change is journaled under the principal that
   * made it.
   */
  readonly access?: ControlPlaneAccess;
}

export interface ControlPlaneAccess {
  /** The foundation's and the workspaces `/control/v1` routes. */
  readonly api: Hono;
  /** The audit actor of a request the gate authorized. */
  actor(c: Context): CoordinatorActor;
  /** Whether a request the gate allowed would still be allowed now; the event stream re-checks with it. */
  stillAuthorized(c: Context): Promise<boolean>;
  /** Whether the request's principal may read the stored credential names (`credentials.read`). */
  readsCredentials(c: Context): boolean;
  /** Original interactive session's fresh idle deadline, never extended by a suite. */
  sessionIdleDeadline?(c: Context): Promise<number | undefined>;
}

// What a route is mutating, for the audit event. Resource ids must be stable and
// SECRET-FREE (virtual keys use their public ids, never the raw token).
interface AuditSpec {
  readonly action: ControlAuditAction;
  readonly resource?: ControlEventResource;
  readonly changedFields?: ReadonlyArray<ControlChangedField>;
  /** Endpoint rates are a separate privileged price intent on the SAME publication. */
  readonly priceIntent?: { readonly action: 'price_override.set' | 'price_override.delete'; readonly memberId: string };
}

/** What an operator save changed in the installed routers: their plan digests and each router's dropped and added members. */
export interface DetachedPlanChange {
  readonly previousDigest: string;
  readonly candidateDigest: string;
  readonly routers: readonly { readonly modelGroupId: string; readonly removed: readonly string[]; readonly added: readonly string[] }[];
}

function detachedPlanChange(previous: DetachedRouterPlan, candidate: DetachedRouterPlan): DetachedPlanChange {
  const routers = [...new Set([...Object.keys(previous.members), ...Object.keys(candidate.members)])].sort().flatMap((modelGroupId) => {
    const before = new Set(previous.members[modelGroupId] ?? []);
    const after = new Set(candidate.members[modelGroupId] ?? []);
    const removed = [...before].filter((id) => !after.has(id)).sort();
    const added = [...after].filter((id) => !before.has(id)).sort();
    return removed.length === 0 && added.length === 0 ? [] : [{ modelGroupId, removed, added }];
  });
  return { previousDigest: previous.digest, candidateDigest: candidate.digest, routers };
}

interface ErrorBody {
  readonly error: {
    readonly message: string;
    readonly type: string;
    readonly code: string;
    readonly problems?: readonly OperatorModelProblem[] | readonly StrategyTreeError[];
  };
}

// A lock timeout's typed message names the local sentinel path; the onError
// handler sends it to the operator log and the client gets only a path-free,
// retryable ServiceUnavailable. The control API has no Retry-After policy for
// this class of 503, so this deliberately sets no header.
function errorResponse(err: unknown, warn: (message: string) => void): { status: number; body: ErrorBody } {
  if (err instanceof AccessApiError) return { status: err.status, body: err.toBody() };
  if (err instanceof AuditDisabledError) {
    // `mode: off` without the break-glass override: auditing is DELIBERATELY off,
    // so the versioned control API is read-only by policy. 403 (not 503): nothing
    // is broken and retrying won't help — the code `audit_disabled` is the stable,
    // documented contract, distinct from the transient 503 AuditUnavailable.
    return { status: 403, body: { error: { message: err.message, type: 'invalid_request_error', code: 'audit_disabled' } } };
  }
  if (err instanceof AuditUnavailableError) {
    // local-required refused the mutation because audit intent couldn't be made
    // durable — the running gateway is unchanged.
    return { status: 503, body: { error: { message: err.message, type: 'api_error', code: 'AuditUnavailable' } } };
  }
  if (err instanceof ExclusiveFileLockTimeoutError) {
    // Keep the typed persistence failure intact until the coordinator has
    // recorded its bounded `lock_timeout` outcome. Only this HTTP boundary
    // removes the local sentinel path from the client-visible error.
    const publicError = new GatewayError(
      'ServiceUnavailable',
      'configuration storage is busy with another write; wait for it to finish and retry the mutation.'
    );
    return { status: publicError.status, body: { error: { message: publicError.message, type: publicError.openAiType, code: publicError.code } } };
  }
  if (err instanceof AdminStrategyValidationError) return { status: 400, body: { error: { message: err.message, type: 'invalid_request_error', code: 'invalid_model_group_strategy', problems: err.problems } } };
  if (err instanceof OperatorDeclarationError) {
    // Every static problem in the submitted list, so a client can show each inline.
    return { status: 400, body: { error: { message: err.message, type: 'invalid_request_error', code: 'invalid_custom_models', problems: err.problems } } };
  }
  if (isGatewayError(err)) {
    return { status: err.status, body: { error: { message: err.message, type: err.openAiType, code: err.code } } };
  }
  return internalErrorResponse(err, warn);
}

/**
 * How many times a mutation is recomputed after losing a store-write conflict —
 * `PUT /keys/:name` re-seals after a compare-and-swap refusal, and every
 * whole-state mutation recomputes after the store's monotonic floor refuses a
 * write whose snapshot a concurrent credential set superseded.
 *
 * One per writer this request can lose to, and only in-process writers can be
 * lost to more than once (see the loops). Concurrent control-plane mutations
 * are operator actions on a single-instance gateway, so a handful covers every
 * real interleaving while keeping an unwinnable conflict from spinning.
 */
const WRITE_CONFLICT_RETRIES = 8;

// Keep the status registration's inference separate from the mutable app and
// the unrelated control-plane mutations; the factory registers this same route.
export function registerControlStatusRoute(app: Hono, deps: Pick<ControlPlaneDeps, 'controller' | 'access' | 'compiledAddresses'>) {
  const route = app.get('/status', (c) => {
    const state = deps.controller.state();
    const body = status(state, deps.compiledAddresses?.modelGroupStatus(state));
    // The stored credential names are credentials.read's to see, as at /keys.
    return c.json(deps.access === undefined || deps.access.readsCredentials(c) ? body : { ...body, keyNames: [] }, 200);
  });
  return { status: { route } };
}

export function createControlPlaneApp(deps: ControlPlaneDeps) {
  const app = new Hono();
  const mutationSerialiser = deps.mutationSerialiser ?? createMutationSerialiser();
  const warn = deps.warn ?? ((message: string) => console.warn(message));

  app.onError((err, c) => {
    // A stale sentinel from a crashed writer never clears itself: the recovery
    // step (which file to delete) is only in this message.
    if (err instanceof ExclusiveFileLockTimeoutError) warn(`[tokedex] control-plane mutation refused: ${err.message}`);
    const { status: code, body } = errorResponse(err, warn);
    return c.json(body, contentStatus(code));
  });

  // No gate here: the standalone root registers user management's single
  // gate on this app's prefix before any sub-app is mounted; it authorizes
  // every route from the table.
  // The principal each change is journaled under: whoever the gate
  // authorized, or the master key where this app is composed without user
  // management (unit tests, behind `master-gated.fixtures.ts`).
  const masterActor: CoordinatorActor = { kind: 'master_key', principal: deps.masterKeyVerifier, authMethod: 'bearer' };
  const actorOf = (c: Context): CoordinatorActor => deps.access?.actor(c) ?? masterActor;

  // PREPARE → PERSIST → ACTIVATE (OBS1 hazard fix). Preparation runs the
  // validateConfig gate and builds the next handler WITHOUT touching the running
  // gateway; a prepare-time Configuration failure is client-caused, so it
  // surfaces as 400 and nothing has changed. Persistence makes the candidate
  // durable BEFORE the live swap, so a persist failure leaves the running gateway
  // unchanged (still serving the old config) and propagates as an error.
  // Activation is a single non-throwing reference swap. A crash between persist
  // and activate restarts into the new durable state, never having returned
  // success — which is why the durable write must precede activation.
  // The seam callbacks, shared by the audited and direct paths. Preparation maps
  // a Configuration failure (client-supplied data) to a 400 so the coordinator's
  // rethrow surfaces correctly.
  function seamFor(next: StoreState, persistOptions?: StoreWriteOptions) {
    return {
      prepare: () => {
        try {
          return deps.controller.prepare(next);
        } catch (err) {
          if (isGatewayError(err) && err.kind === 'Configuration') throw new GatewayError('BadRequest', err.message);
          throw err;
        }
      },
      persist: (_prepared: ReturnType<GatewayController['prepare']>) => deps.persist(next, persistOptions),
      activate: (prepared: ReturnType<GatewayController['prepare']>) => deps.controller.activate(prepared),
    };
  }

  // Callers mint `requestId` once, before their retry loop, so every attempt of
  // one request shares it.
  async function commit(next: StoreState, audit: AuditSpec, requestId: string, actor: CoordinatorActor, persistOptions?: StoreWriteOptions, publicationId?: string, onDetachedPlanChange?: (change: DetachedPlanChange) => void): Promise<void> {
    // Every whole-document write is a compare-and-swap on the revision this
    // mutation was computed from: with a shared store, another replica may
    // have published in between, and replacing its document with one derived
    // from an older snapshot would silently undo its change.
    const before = deps.controller.state();
    const candidate = nextStoreState(before, next, publicationId);
    const beforeRevision = storeRevisionIdentity(before);
    const guard: NonNullable<StoreWriteOptions['guard']> = (durable) => {
      if (durable !== undefined && storeRevisionIdentity(durable) !== beforeRevision) {
        throw new StoreGenerationConflictError(
          storeGenerationOf(durable) + 1,
          storeGenerationOf(candidate),
        );
      }
      persistOptions?.guard?.(durable);
    };
    // An operator save approves the installed router membership it changes:
    // the audit names the candidate plan, and the store publishes it with the
    // settings only while it is still exactly the plan they produce.
    const planOf = deps.compiledAddresses?.detachedPlan;
    const previousPlan = planOf?.(before);
    const candidatePlan = previousPlan === undefined ? undefined : planOf!(candidate);
    const planChange = previousPlan === undefined || candidatePlan === undefined || previousPlan.digest === candidatePlan.digest
      ? undefined : detachedPlanChange(previousPlan, candidatePlan);
    const run = seamFor(candidate, { ...persistOptions, guard, ...(planChange === undefined ? {} : { approvedDetachedPlan: planChange.candidateDigest }) });
    const persist = run.persist;
    if (publicationId !== undefined && deps.qualification?.shared !== undefined) {
      run.persist = async (prepared) => {
        try { await persist(prepared); }
        catch (error) {
          const durable = await deps.qualification!.shared!.readState();
          if (durable.storePublicationId !== publicationId) throw error;
        }
      };
    }
    if (deps.coordinator === undefined) {
      // Unaudited fallback (embeddable/test): prepare → persist → activate.
      const prepared = run.prepare();
      await run.persist(prepared);
      run.activate(prepared);
      if (planChange !== undefined) onDetachedPlanChange?.(planChange);
      return;
    }
    const descriptor: MutationDescriptor = {
      action: audit.action,
      source: 'control_http',
      // For the master key the PRINCIPAL is the stored verifier, not the
      // token — the token no longer exists anywhere in this process to name.
      // The journal fingerprints whatever it is given, so the actor id stays
      // stable and secret-free; what changed is that the input is already
      // one-way.
      actor,
      ...(audit.resource !== undefined ? { resource: audit.resource } : {}),
      ...(audit.changedFields !== undefined ? { changedFields: audit.changedFields } : {}),
      beforeRevision,
      candidateRevision: storeRevisionIdentity(candidate),
      requestId,
      ...(planChange === undefined ? {} : { correlationId: planChange.candidateDigest, previousPlanDigest: planChange.previousDigest }),
    };
    const coordinator = deps.coordinator;
    if (audit.priceIntent === undefined) await coordinator.runMutation(descriptor, run);
    else {
      const priceIntent = audit.priceIntent;
      // Both intents must be durable before the one config write. They share
      // exact revisions and request identity; failure of either refuses it.
      await coordinator.runMutation(descriptor, {
        prepare: run.prepare,
        persist: (prepared) => coordinator.runMutation({ ...descriptor, action: priceIntent.action,
          resource: { type: 'price_override', id: `custom:${priceIntent.memberId}` }, changedFields: ['price'] }, {
          prepare: () => prepared,
          persist: run.persist,
          activate: () => undefined,
        }),
        activate: run.activate,
      });
    }
    if (planChange !== undefined) onDetachedPlanChange?.(planChange);
  }

  /**
   * Commit a whole-state mutation, recomputed from the LIVE controller state on
   * each attempt, retrying when the store's monotonic floor refuses the write
   * (`CredentialVersionRegressionError` — the snapshot predates a concurrent
   * credential set). The retry converges for in-process conflicts: the winning
   * credential writer activated before its persist returned, so the next
   * `mutate` runs over a state that already carries its version. A conflict
   * raised by another PROCESS never converges here — nothing re-reads the file
   * — so past the bound the floor's error surfaces, and its message is the
   * operator's recovery. Returns the state that was committed, for routes that
   * answer from it.
   */
  async function commitLatestUnserialized(mutate: (state: StoreState) => StoreState, audit: AuditSpec | ((state: StoreState) => AuditSpec), actor: CoordinatorActor, authorize?: () => Promise<void>, publicationId?: string, onDetachedPlanChange?: (change: DetachedPlanChange) => void): Promise<StoreState> {
    await deps.refresh?.();
    const requestId = mintControlRequestId();
    for (let attempt = 0; ; attempt += 1) {
      await authorize?.();
      const current = deps.controller.state();
      const next = mutate(current);
      try {
        await commit(next, typeof audit === 'function' ? audit(current) : audit, requestId, actor, undefined, publicationId, onDetachedPlanChange);
        return next;
      } catch (error) {
        if (error instanceof StoreGenerationConflictError && deps.refresh !== undefined && attempt < WRITE_CONFLICT_RETRIES) {
          await deps.refresh();
          continue;
        }
        if (error instanceof CredentialVersionRegressionError && attempt < WRITE_CONFLICT_RETRIES) {
          if (deps.refresh !== undefined) await deps.refresh();
          continue;
        }
        throw error;
      }
    }
  }

  /** `audit` may be decided from the exact state each attempt mutates. */
  async function commitLatest(mutate: (state: StoreState) => StoreState, audit: AuditSpec | ((state: StoreState) => AuditSpec), actor: CoordinatorActor, onDetachedPlanChange?: (change: DetachedPlanChange) => void): Promise<StoreState> {
    return mutationSerialiser.run(() => commitLatestUnserialized(mutate, audit, actor, undefined, undefined, onDetachedPlanChange));
  }

  /** An operator routing save, answered with the router membership change it approved. */
  async function commitRouting(mutate: (state: StoreState) => StoreState, audit: AuditSpec | ((state: StoreState) => AuditSpec), actor: CoordinatorActor): Promise<{ readonly next: StoreState; readonly planChange?: DetachedPlanChange }> {
    let planChange: DetachedPlanChange | undefined;
    const next = await commitLatest(mutate, audit, actor, (change) => { planChange = change; });
    return { next, ...(planChange === undefined ? {} : { planChange }) };
  }

  registerControlStatusRoute(app, deps);

  app.get('/catalogue/reports', (c) => c.json({ reports: deps.controller.state().catalogueReports ?? [] }));
  app.post('/catalogue/reports/:id/acknowledge', async (c) => {
    const id = c.req.param('id');
    const next = await commitLatest((state) => acknowledgeCatalogueReport(state, id), {
      action: 'catalogue.release.apply', resource: { type: 'config', id: `catalogue.report.${id}` }, changedFields: ['adminConfiguration'],
    }, actorOf(c));
    return c.json({ reports: next.catalogueReports ?? [] });
  });

  const compiledGroups = deps.compiledGroups;
  if (compiledGroups !== undefined) {
    app.patch('/compiled/groups/:groupId', async (c) => {
      const groupId = c.req.param('groupId');
      const enabled = readEnabled(await readJson(c.req.raw));
      const next = await commitLatest(
        (state) => compiledGroups.mutate(state, enabled ? { kind: 'enable', groupId } : { kind: 'disable', groupId }),
        {
          action: enabled ? 'compiled_group.enable' : 'compiled_group.disable',
          resource: { type: 'public_exposure_group', id: groupId },
          changedFields: ['enabled'],
        },
        actorOf(c),
      );
      return c.json(compiledGroups.group(next, groupId));
    });
  }

  const compiledAddresses = deps.compiledAddresses;
  if (compiledAddresses !== undefined || compiledGroups !== undefined) {
    app.patch('/compiled/toggles', async (c) => {
      const changes = narrowModelToggleChanges(await readJson(c.req.raw));
      const { planChange } = await commitRouting((state) => compiledAddresses !== undefined
        ? compiledAddresses.editToggles(state, changes)
        : compiledGroups!.mutateToggles(state, changes), {
        action: 'compiled_group.update',
        resource: { type: 'config', id: 'compiled-model-toggles' },
        changedFields: compiledAddresses === undefined ? ['enabled'] : ['adminConfiguration'],
      }, actorOf(c));
      return c.json({ updated: changes.length, ...(planChange === undefined ? {} : { detachedPlanChange: planChange }) });
    });
  }
  app.get('/compiled/capabilities', (c) => c.json(compiledAddresses === undefined
    ? READ_ONLY_ADMIN_CAPABILITIES
    : compiledAdminCapabilities(compiledAddresses.view(deps.controller.state()), deps.customModels, compiledAddresses.strategyView(deps.controller.state()))));
  if (compiledAddresses !== undefined) {
    // A custom member is as available as its custom model; the code says why one is not.
    const customMemberStatus = (customModel: string) => {
      const statuses = (deps.controller.customModelStatuses?.() ?? []).filter((entry) => publicModelIdKey(entry.publicModelId) === publicModelIdKey(customModel));
      const reason = statuses.some((entry) => entry.status === 'serving') ? undefined : statuses.length === 0 ? 'not_declared' : statuses[0]!.problem?.code ?? 'disabled';
      return { available: reason === undefined, ...(reason === undefined ? {} : { reason }) };
    };
    // Each operator router's custom members, with whether each serves now and why not: the Engine's reason where it serves the router.
    const addressesView = (state: ReturnType<typeof deps.controller.state>) => {
      const view = compiledAddresses.view(state);
      const served = deps.controller.routerCustomMemberStatuses?.() ?? [];
      return { ...view, modelGroups: view.modelGroups.map((group) => {
        const compiledIds = new Set(Object.entries(view.intent.addresses).flatMap(([clientDialectId, entries]) => Object.entries(entries).flatMap(([address, entry]) =>
          entry.target !== null && 'modelGroupId' in entry.target && entry.target.modelGroupId === group.modelGroupId ? [`${clientDialectId}\0${operatorModelGroupId(group.modelGroupId, address)}`] : [])));
        const members = (view.intent.modelGroups?.[group.modelGroupId]?.members ?? []).flatMap((member, position) => {
          if (!isCustomMember(member)) return [];
          const engine = served.filter((entry) => compiledIds.has(`${entry.clientDialectId}\0${entry.modelGroupId}`) && publicModelIdKey(entry.customModel) === publicModelIdKey(member.customModel));
          const skipped = engine.find((entry) => !entry.available);
          const status = engine.length === 0 ? customMemberStatus(member.customModel) : { available: skipped === undefined, ...(skipped?.reason === undefined ? {} : { reason: skipped.reason }) };
          return [{ position, customModel: member.customModel, ...status }];
        });
        return members.length === 0 ? group : { ...group, customMembers: members };
      }) };
    };
    app.get('/compiled/addresses', (c) => c.json(addressesView(deps.controller.state())));
    app.get('/compiled/model-group-strategies', (c) => c.json(compiledAddresses.strategyView(deps.controller.state())));
    app.get('/compiled/model-group-strategies/:strategyId/explain', (c) => c.json(compiledAddresses.explainStrategy(deps.controller.state(), c.req.param('strategyId'), c.req.query('model-group'))));
    app.put('/compiled/model-group-strategies/:strategyId', async (c) => {
      const id = c.req.param('strategyId');
      const json = await readStrategyJson(c.req.raw);
      let existed = false;
      const next = await commitLatest((state) => compiledAddresses.putStrategyJson(state, id, json), (state) => {
        existed = compiledAddresses.hasStrategy(state, id);
        return { action: existed ? 'compiled_group.update' : 'compiled_group.create', resource: { type: 'model_group_strategy', id }, changedFields: ['adminConfiguration'] };
      }, actorOf(c));
      return c.json(compiledAddresses.strategyView(next), existed ? 200 : 201);
    });
    app.delete('/compiled/model-group-strategies/:strategyId', async (c) => {
      const id = c.req.param('strategyId');
      const next = await commitLatest((state) => compiledAddresses.deleteStrategy(state, id), { action: 'compiled_group.delete', resource: { type: 'model_group_strategy', id }, changedFields: ['adminConfiguration'] }, actorOf(c));
      return c.json(compiledAddresses.strategyView(next));
    });

    app.patch('/compiled/source-edits/:groupId', async (c) => {
      const groupId = c.req.param('groupId');
      const patch = readSourceEditPatch(await readJson(c.req.raw));
      const onlyEnabled = Object.keys(patch).length === 1 && patch.enabled !== undefined;
      const { next, planChange } = await commitRouting((state) => compiledAddresses.editSource(state, groupId, patch), {
        action: onlyEnabled ? (patch.enabled ? 'compiled_group.enable' : 'compiled_group.disable') : 'compiled_group.update',
        resource: { type: 'public_exposure_group', id: groupId },
        changedFields: [
          ...(patch.enabled === undefined ? [] : ['enabled' as const]),
          ...(patch.listed === undefined && patch.routing === undefined ? [] : ['adminConfiguration' as const]),
        ],
      }, actorOf(c));
      return c.json({ ...compiledAddresses.view(next), ...(planChange === undefined ? {} : { detachedPlanChange: planChange }) });
    });

    app.delete('/compiled/source-edits/:groupId', async (c) => {
      const groupId = c.req.param('groupId');
      const { next, planChange } = await commitRouting((state) => compiledAddresses.removeStaleSourceEdit(state, groupId), {
        action: 'compiled_group.delete',
        resource: { type: 'public_exposure_group', id: groupId },
        changedFields: ['adminConfiguration'],
      }, actorOf(c));
      return c.json({ ...compiledAddresses.view(next), ...(planChange === undefined ? {} : { detachedPlanChange: planChange }) });
    });

    // Every address edit in one body lands in one publication, so a rename
    // (release one id, add another) is never half applied.
    app.patch('/compiled/addresses', async (c) => {
      const changes = narrowAdminAddressChanges(await readJson(c.req.raw));
      const addresses = [...new Set(changes.map((change) => `${change.clientDialectId}/${change.address.slice(0, 128)}`))].sort();
      const { next, planChange } = await commitRouting((state) => compiledAddresses.editAddresses(state, changes), (state) => {
        const audit = compiledAddresses.audit(state, changes);
        return {
          action: `compiled_group.${audit.action}`,
          resource: { type: 'public_exposure_group', id: addresses.join(', ') },
          changedFields: [...(audit.reviewedAddressChanged ? ['modelId' as const] : []), 'adminConfiguration'],
        };
      }, actorOf(c));
      return c.json({ ...compiledAddresses.view(next), ...(planChange === undefined ? {} : { detachedPlanChange: planChange }) });
    });

    // A dry run of the PATCH above, for its review: derived like the edit, never saved or audited.
    app.post('/compiled/addresses/preview', async (c) => {
      const changes = narrowAdminAddressChanges(await readJson(c.req.raw));
      return c.json(compiledAddresses.previewAddresses(deps.controller.state(), changes));
    });

    // A dry run of the PUT below, for the router editor: checked like the write, never saved or audited.
    app.post('/compiled/model-groups/preview', async (c) => {
      const body = await readJson(c.req.raw);
      const { preview, state } = compiledAddresses.previewModelGroup(deps.controller.state(), body);
      // Readiness inspects catalogue members; a custom member's availability is its custom model's.
      const custom = new Set(preview.customMembers.map((member) => member.modelId));
      const rankedModels = preview.explanation.members.filter((member) => member.outcome === 'ranked' && !custom.has(member.model))
        .sort((a, b) => (a.outcome === 'ranked' ? a.position : Infinity) - (b.outcome === 'ranked' ? b.position : Infinity)).map((member) => member.model);
      const formats = [...new Set(preview.members.flatMap((member) => Object.keys(member.sourceGroupIds)))];
      const inspected = state === undefined ? undefined : await deps.controller.inspectModelGroups?.(formats.map((clientDialectId) => ({
        rankedModels,
        members: preview.members.some((member) => member.sourceGroupIds[clientDialectId] === undefined) ? [] : preview.members.map((member) => ({
          modelId: member.modelId, groupId: member.sourceGroupIds[clientDialectId]!, providers: member.permittedProviders,
        })),
      })), state);
      const readiness = formats.map((clientDialectId, index) => ({ clientDialectId, ...(inspected?.[index] ?? { candidates: [] }) }));
      // A custom member serving its custom model may still be one the strategy leaves out, for want of a fact.
      const customMembers = preview.customMembers.map((member) => {
        const status = customMemberStatus(member.customModel);
        const excluded = preview.explanation.members.find((entry) => entry.model === member.modelId && entry.outcome === 'excluded');
        return { ...member, ...(status.available && excluded?.outcome === 'excluded' ? { available: false, reason: `strategy-${excluded.reason}` } : status) };
      });
      return c.json({ ...preview, customMembers, readiness });
    });

    app.put('/compiled/model-groups/:modelGroupId', async (c) => {
      const modelGroupId = c.req.param('modelGroupId');
      const body = await readJson(c.req.raw);
      let existed = false;
      const next = await commitLatest((state) => compiledAddresses.putModelGroup(state, modelGroupId, body), (state) => {
        existed = compiledAddresses.hasModelGroup(state, modelGroupId);
        return {
          action: existed ? 'compiled_group.update' : 'compiled_group.create',
          resource: { type: 'public_exposure_group', id: modelGroupId },
          changedFields: ['adminConfiguration'],
        };
      }, actorOf(c));
      return c.json(addressesView(next), existed ? 200 : 201);
    });

    app.delete('/compiled/model-groups/:modelGroupId', async (c) => {
      const modelGroupId = c.req.param('modelGroupId');
      const next = await commitLatest((state) => compiledAddresses.deleteModelGroup(state, modelGroupId), {
        action: 'compiled_group.delete',
        resource: { type: 'public_exposure_group', id: modelGroupId },
        changedFields: ['adminConfiguration'],
      }, actorOf(c));
      return c.json(compiledAddresses.view(next));
    });

    app.patch('/compiled/model-group-edits/:modelGroupId', async (c) => {
      const modelGroupId = c.req.param('modelGroupId');
      const patch = readSourceEditPatch(await readJson(c.req.raw));
      // A router's members route themselves; provider routing is a source Group's.
      if (patch.routing !== undefined) throw new GatewayError('BadRequest', 'a ModelGroup edit cannot set routing; set it on each member\'s source Group');
      const onlyEnabled = Object.keys(patch).length === 1 && patch.enabled !== undefined;
      const next = await commitLatest((state) => compiledAddresses.editReviewedModelGroup(state, modelGroupId, patch), {
        action: onlyEnabled ? (patch.enabled ? 'compiled_group.enable' : 'compiled_group.disable') : 'compiled_group.update',
        resource: { type: 'public_exposure_group', id: modelGroupId },
        changedFields: [
          ...(patch.enabled === undefined ? [] : ['enabled' as const]),
          ...(patch.listed === undefined ? [] : ['adminConfiguration' as const]),
        ],
      }, actorOf(c));
      return c.json(compiledAddresses.view(next));
    });

    app.delete('/compiled/model-group-edits/:modelGroupId', async (c) => {
      const modelGroupId = c.req.param('modelGroupId');
      const next = await commitLatest((state) => compiledAddresses.removeStaleReviewedModelGroupEdit(state, modelGroupId), {
        action: 'compiled_group.delete',
        resource: { type: 'public_exposure_group', id: modelGroupId },
        changedFields: ['adminConfiguration'],
      }, actorOf(c));
      return c.json(compiledAddresses.view(next));
    });
  }

  const customModels = deps.customModels;
  const qualification = customModels === undefined || deps.qualification === undefined ? undefined : createCustomModelQualification({
    ...deps.qualification, manager: customModels, env: deps.env, state: () => deps.controller.state(),
    publish: (mutate, authorize, principal, publicationId) => mutationSerialiser.run(async () => {
      if (deps.qualification?.shared !== undefined && (deps.coordinator?.mode !== 'local-required' || deps.coordinator.journal === undefined)) {
        throw new AccessApiError('validation_failed', 'shared qualification requires local-required audit intent and an available journal');
      }
      try {
        await commitLatestUnserialized(mutate, { action: 'provider.update', changedFields: ['adminConfiguration'] }, coordinatorActorFor(principal), authorize, publicationId);
      } catch (error) {
        // A transport error is not a CAS conflict: do not replay a possibly
        // committed transition. Only this exact durable publication resolves it.
        if (publicationId !== undefined && deps.qualification?.shared !== undefined) {
          const durable = await deps.qualification.shared.readState();
          if (durable.storePublicationId === publicationId) { await deps.refresh?.(); return; }
        }
        throw error;
      }
    }),
  });
  if (customModels !== undefined) {
    app.get('/compiled/custom-model-providers', (c) => c.json({ providers: customModels.providers(deps.controller.state(), c.req.query('workspaceId')) }));
    app.get('/compiled/custom-model-pools', (c) => c.json({ pools: customModels.pools(c.req.query('workspaceId')) }));
    app.get('/compiled/custom-models', (c) => c.json({ customModels: customModels.list(deps.controller.state()),
      ...(qualification !== undefined && deps.access?.sessionIdleDeadline !== undefined ? {} : {
        qualificationUnavailableReason: 'This gateway cannot safely account for qualification spending. Use a single-writer gateway with authoritative local accounting, or configure Postgres for configuration, access and spend together. An interactive administrator session is required.',
      }),
    }));

    app.post('/compiled/custom-models/:publicModelId/qualification', async (c) => {
      if (qualification === undefined || deps.access?.sessionIdleDeadline === undefined) throw new AccessApiError('validation_failed', 'qualification requires either single-writer local accounting or a coherent Postgres configuration, access and spend composition');
      const body = await readJson(c.req.raw);
      if (!isObject(body) || Object.keys(body).some((key) => !['revision', 'previousRunId', 'workspaceId', 'capUsd', 'consent'].includes(key))
        || (body['previousRunId'] !== undefined && typeof body['previousRunId'] !== 'string')
        || typeof body['revision'] !== 'string' || typeof body['workspaceId'] !== 'string' || body['consent'] !== true) throw new AccessApiError('validation_failed', 'qualification requires the current revision, workspace, explicit cap and consent');
      const sessionIdleDeadline = await deps.access.sessionIdleDeadline(c);
      if (sessionIdleDeadline === undefined) throw new AccessApiError('session_required', 'qualification requires an interactive administrator session');
      const publicModelId = c.req.param('publicModelId');
      const provider = c.req.query('provider');
      const device = c.req.header('X-TOKEDEX-Qualification-Session') !== undefined;
      let accept!: (runId: string) => void;
      const accepted = new Promise<string>((resolve) => { accept = resolve; });
      const completion = qualification.start({ publicModelId, revision: body['revision'], workspaceId: body['workspaceId'], capUsd: body['capUsd'], consent: true,
        ...(provider === undefined ? {} : { provider }),
        ...(typeof body['previousRunId'] === 'string' ? { previousRunId: body['previousRunId'] } : {}),
        ...(device ? { accepted: accept } : {}),
        principal: gateDecision(c).principal, sessionIdleDeadline, stillAuthorized: () => deps.access!.stillAuthorized(c) });
      if (device) {
        // Exactly this published claim, not whichever run a later list happens to show.
        // The completion remains gateway-owned, including on a lost acknowledgement.
        const runId = await Promise.race([accepted, completion.then(() => { throw new AccessApiError('validation_failed', 'qualification ended without an accepted handle'); })]);
        void completion.catch(() => undefined);
        return c.json({ publicModelId, ...(provider === undefined ? {} : { provider }), runId, status: 'testing' }, 202);
      }
      await completion;
      const models = customModels.list(deps.controller.state());
      return c.json(models.find((model) => model.publicModelId === publicModelId && model.qualification?.runId !== undefined
        && (provider === undefined || model.provider === provider) && model.revision === body['revision']));
    });

    app.post('/compiled/custom-models/:publicModelId/qualification/cancel', async (c) => {
      if (qualification === undefined) throw new AccessApiError('validation_failed', 'qualification is unavailable on this host');
      const body = await readJson(c.req.raw);
      if (!isObject(body) || Object.keys(body).some((key) => key !== 'runId') || typeof body['runId'] !== 'string') throw new AccessApiError('validation_failed', 'cancellation requires the exact run ID');
      await qualification.cancel(c.req.param('publicModelId'), body['runId'], c.req.query('provider'));
      return c.json({ cancelled: true });
    });

    app.post('/compiled/custom-models', async (c) => {
      const declaration = await readJson(c.req.raw);
      const publicModelId = isObject(declaration) && typeof declaration['publicModelId'] === 'string' ? declaration['publicModelId'] : '';
      const baseUrl = isObject(declaration) && typeof declaration['baseUrl'] === 'string' ? declaration['baseUrl'] : undefined;
      const provider = operatorDeclarationProvider(declaration);
      const memberId = customModelMemberId(publicModelId, provider);
      const next = await commitLatest(
        (state) => customModels.add(state, declaration),
        { action: 'provider.create', resource: customModelResource(memberId, baseUrl), changedFields: ['originId'],
          ...(isObject(declaration) && Object.hasOwn(declaration, 'price') ? { priceIntent: { action: 'price_override.set' as const, memberId } } : {}) },
        actorOf(c),
      );
      const models = customModels.list(next);
      return c.json(models[customModelMemberIndex(models, publicModelId, provider)], 201);
    });

    app.put('/compiled/custom-models/:publicModelId', async (c) => {
      const publicModelId = c.req.param('publicModelId');
      const body = await readJson(c.req.raw);
      if (!isObject(body) || Object.keys(body).some((key) => key !== 'revision' && key !== 'declaration') || typeof body['revision'] !== 'string' || body['declaration'] === undefined) {
        throw new GatewayError('BadRequest', 'custom model edit requires its current revision and complete declaration');
      }
      const declaration = body['declaration'];
      const baseUrl = isObject(declaration) && typeof declaration['baseUrl'] === 'string' ? declaration['baseUrl'] : undefined;
      const provider = c.req.query('provider');
      const memberId = customModelMemberId(publicModelId, operatorDeclarationProvider(declaration));
      const next = await commitLatest(
        (state) => customModels.replace(state, publicModelId, body['revision'] as string, declaration, provider),
        { action: 'provider.update', resource: customModelResource(memberId, baseUrl), changedFields: ['originId'],
          priceIntent: { action: isObject(declaration) && Object.hasOwn(declaration, 'price') ? 'price_override.set' : 'price_override.delete', memberId } },
        actorOf(c),
      );
      const models = customModels.list(next);
      return c.json(models[customModelMemberIndex(models, publicModelId, provider)]);
    });

    app.patch('/compiled/custom-models/:publicModelId', async (c) => {
      const publicModelId = c.req.param('publicModelId');
      const body = await readJson(c.req.raw);
      if (!isObject(body) || Object.keys(body).some((key) => key !== 'listed' && key !== 'expectedListed')
        || typeof body['listed'] !== 'boolean' || typeof body['expectedListed'] !== 'boolean') {
        throw new GatewayError('BadRequest', 'visibility edit requires listed and expectedListed booleans');
      }
      const { listed, expectedListed } = body;
      await commitLatest((state) => customModels.setListed(state, publicModelId, listed, expectedListed), {
        action: 'compiled_group.update', resource: { type: 'public_exposure_group', id: publicModelId }, changedFields: ['adminConfiguration'],
      }, actorOf(c));
      return c.json({ publicModelId, listed });
    });

    app.delete('/compiled/custom-models/:publicModelId', async (c) => {
      const publicModelId = c.req.param('publicModelId');
      const provider = c.req.query('provider');
      let removed: AdminCustomModelView | undefined;
      await commitLatest(
        (state) => {
          const models = customModels.list(state);
          removed = models[customModelMemberIndex(models, publicModelId, provider)];
          return customModels.remove(state, publicModelId, provider, c.req.query('revision'));
        },
        () => {
          const memberId = customModelMemberId(publicModelId, removed?.provider);
          return { action: 'provider.delete', resource: customModelResource(memberId, removed?.baseUrl), changedFields: ['originId'],
            priceIntent: { action: 'price_override.delete', memberId } };
        },
        actorOf(c),
      );
      return c.json({ removed: publicModelId, ...(provider === undefined ? {} : { provider }) });
    });

    app.delete('/compiled/custom-model-entries/:index', async (c) => {
      const body = await readJson(c.req.raw);
      if (!isObject(body) || Object.keys(body).some((key) => key !== 'revision') || typeof body['revision'] !== 'string') throw new GatewayError('BadRequest', 'entry removal requires its current revision');
      const index = Number(c.req.param('index'));
      await commitLatest(
        (state) => customModels.removeEntry(state, index, body['revision'] as string),
        (state) => {
          const member = customModels.list(state)[index];
          const memberId = member === undefined ? `entry:${index}` : customModelMemberId(member.publicModelId, member.provider);
          return { action: 'provider.delete', changedFields: ['originId'], priceIntent: { action: 'price_override.delete', memberId } };
        },
        actorOf(c),
      );
      return c.json({ removedEntry: index });
    });
  }

  const list = app.get('/keys', (c) => c.json(listCredentialBindings(deps.controller.state(), deps.env, {
    unseal: deps.custody.resolveBinding, sealedReady: (state, name) => deps.custody.isBindingReady(state, name),
    ...(deps.pooledReferences === undefined ? {} : { pooledReferences: deps.pooledReferences }) }), 200));

  const set = app.put('/keys/:name', async (c) => {
    const name = c.req.param('name');
    const body = parseKeyValueBody(await readJson(c.req.raw));
    // BEFORE `custody.seal`: a reserved name is refused without doing
    // KEK work or staging a credential for a mutation that must not happen.
    assertStorableCredentialName(name);
    // SEAL FIRST, COMMIT SECOND. The raw value never reaches `StoreState`, so
    // there is no ordering in which a persist could write it: `commit` is
    // handed a state whose credential is already an envelope. A custody failure
    // (no KEK, unwritable key directory, a tier the build cannot serve) throws
    // HERE, before prepare/persist/activate — the mutation simply does not
    // happen, and the gateway keeps serving the credential it already had.
    // There is deliberately no catch: falling back to a plaintext write is the
    // one outcome this route must never have.
    // SEAL-AND-COMMIT UNDER A COMPARE-AND-SWAP, retried on conflict. The
    // snapshot decides the next version and `seal` binds it into the AAD — but
    // nothing stops a concurrent set of the same binding from minting the same
    // version off the same snapshot. So the persist carries a guard: the minted
    // version must still be the DURABLE state's successor at publish time, or
    // the write is refused and this loop re-reads, re-seals and tries again.
    //
    // BOUNDED, because the re-read is of the CONTROLLER's state — in-memory,
    // and advanced only by this process's own `activate`. A conflict raised by
    // an in-process writer therefore converges: the winner activated before this
    // retry read, so the next mint is genuinely fresh. A conflict raised by
    // another PROCESS (a CLI `keys set` beside a running server — the case the
    // guard exists to cover) does not: nothing here re-reads the file, so every
    // retry mints the same stale version and is refused again, forever, at one
    // KEK wrap and one lock acquisition apiece. Past this bound the conflict is
    // reported instead — the operator's recovery is to restart the gateway onto
    // the state that other process wrote.
    return mutationSerialiser.run(async () => {
      const requestId = mintControlRequestId();
      for (let attempt = 0; ; attempt += 1) {
        // ONE state snapshot for both the version decision and the write, so the
        // version bound into the AAD is the successor of the version this exact
        // state records.
        const current = deps.controller.state();
        // Checked against THIS snapshot, the one the seal and the write use: a catalogue that rebinds the
        // name between attempts is seen by the attempt that would write.
        if ('value' in body) assertCredentialValue(current, name, body.value, deps.env);
        if ('jsonCredential' in body) assertJsonCredentialWrite(current, name, body.jsonCredential, deps.env);
        const writes = 'value' in body ? new Map([[name, body.value]]) : 'jsonCredential' in body ? new Map([[name, body.jsonCredential]]) : configurationWrites(current, deps.env, name, body.configuration,
          readProviderSetting(current, deps.env, deps.custody.resolveBinding), deps.custody.isBindingReady);
        const staged = new Map<string, StagedCredential>();
        // CACHE-AFTER-COMMIT. The plaintext goes live only once the
        // envelope is durable and activated. Before this, `seal` cached it outright,
        // so a REPLACEMENT whose persistence failed left disk and the controller on
        // the old value while the cache served the rejected one — and the next
        // unrelated mutation rebuilt the data plane onto a credential that had never
        // been committed. The symmetry with the delete route below is the point:
        // custody is told what happened AFTER the seam has spoken, never before.
        try {
          let next = current;
          for (const [binding, value] of writes) {
            assertStorableCredentialName(binding);
            const credential = await deps.custody.seal(current, binding, value);
            staged.set(binding, credential);
            next = setSealedKey(next, binding, credential.stored, credential.credentialVersion);
          }
          // `name` is the ENV-VAR BINDING name (not the secret) — safe as resource id.
          await commit(
            next,
            {
              action: 'credential.set',
              resource: { type: 'credential_binding', id: name },
            },
            requestId,
            actorOf(c),
            { guard: (durable) => {
              for (const [binding, credential] of staged) credentialVersionWriteGuard(binding, credential.credentialVersion)(durable);
            } }
          );
        } catch (error) {
          for (const credential of staged.values()) credential.discard();
          // Two refusals mean "your snapshot is stale, re-seal and go again": the
          // credential CAS (a concurrent set of THIS binding minted the version
          // first) and the store's monotonic floor (a concurrent set of ANOTHER
          // binding landed after this snapshot — the CAS cannot see it, but the
          // whole-state write would still revert it).
          const conflict = error instanceof CredentialVersionConflictError || error instanceof CredentialVersionRegressionError;
          if (conflict && attempt < WRITE_CONFLICT_RETRIES) {
            if (deps.refresh !== undefined) await deps.refresh();
            continue;
          }
          if (error instanceof StoreGenerationConflictError && deps.refresh !== undefined && attempt < WRITE_CONFLICT_RETRIES) {
            await deps.refresh();
            continue;
          }
          throw error;
        }
        for (const credential of staged.values()) credential.commit();
        return c.json({ name, set: true }, 200);
      }
    });
  });

  const remove = app.delete('/keys/:name', async (c) => {
    const name = c.req.param('name');
    return mutationSerialiser.run(async () => {
      await commitLatestUnserialized((state) => removeKey(state, name), { action: 'credential.delete', resource: { type: 'credential_binding', id: name } }, actorOf(c));
      // AFTER the commit, never before: a failed mutation must leave the running
      // process able to keep serving the credential it still has on disk.
      deps.custody.forget(name);
      return c.json({ removed: name }, 200);
    });
  });
  const httpRoutes = { keyList: { route: list }, keySet: { route: set, parseBody: parseKeyValueBody }, keyRemove: { route: remove } };

  // One-click observability toggle: persists `server.observability.enabled` via
  // the SAME audited seam as every other mutation. The embedded store activates
  // on the NEXT restart (option 1 — no hot reload), so this only writes config;
  // the response echoes the persisted value. Audited as a `server_settings`
  // resource with the stable id `server.observability`. No secrets involved.
  app.put('/observability', async (c) => {
    const enabled = readEnabled(await readJson(c.req.raw));
    await commitLatest((state) => setObservabilityEnabled(state, enabled), {
      action: enabled ? 'observability.enable' : 'observability.disable',
      resource: { type: 'server_settings', id: 'server.observability' },
      changedFields: ['observabilityEnabled'],
    }, actorOf(c));
    return c.json({ enabled });
  });

  // The versioned control-event READ plane (`/control/v1/*`): list/detail/SSE +
  // journal status. Mounted here so the root's gate on this prefix covers it;
  // only wired when an audited coordinator is present (the standalone runtime
  // always injects one; the embeddable/test fallback has none and exposes no
  // journal).
  if (deps.coordinator !== undefined) {
    app.route('/v1', createControlEventsApp({
      coordinator: deps.coordinator,
      ...(deps.auditShutdown === undefined ? {} : { stream: { shutdown: deps.auditShutdown } }),
      ...(deps.access === undefined ? {} : { stillAuthorized: deps.access.stillAuthorized }),
    }));
  }
  if (deps.access !== undefined) app.route(CONTROL_API_VERSION_PREFIX, deps.access.api);

  return Object.assign(app, { httpRoutes, closeQualifications: async () => qualification?.close() });
}

// Exported so the observability read plane (`/observability/*`) can reuse the
// EXACT master-only gate rather than re-deriving it — same 401 behavior for a
// missing / malformed / non-master token.
export function requireMasterKey(authHeader: string | undefined, masterKeyVerifier: string, env: EnvSource): void {
  if (authHeader === undefined) {
    throw new GatewayError('Unauthorized', 'missing Authorization header');
  }
  const token = parseGatewayBearerAuthorization(authHeader);
  if (token === undefined || token === '') {
    throw new GatewayError('Unauthorized', 'Authorization header must be of the form "Bearer <key>"');
  }
  // The gate now checks a stored VERIFIER, not a stored token.
  // This was a plain `!==` on the credential that opens the entire control
  // plane — the same prefix-timing signal `authenticate` was fixed for, on the
  // more valuable key. `verifyMasterKey` is constant-time.
  if (!verifyMasterKey(token, masterKeyVerifier, env)) {
    // Virtual keys are valid for the data plane but never the control plane.
    throw new GatewayError('Unauthorized', 'the control plane requires the master key');
  }
}

// Minted once per incoming mutation request for audit correlation. It is
// deliberately NOT read from a client header: an untrusted, unbounded value
// could carry a credential or forge another request's grouping into the
// append-only journal.
function mintControlRequestId(): string {
  return crypto.randomUUID();
}

// A custom model's audit identity carries its origin (scheme, host and port;
// never the path), so re-pointing a model shows in the journal as a move
// between hosts.
function customModelResource(publicModelId: string, baseUrl: string | undefined): ControlEventResource {
  let origin: string | undefined;
  try {
    origin = baseUrl === undefined ? undefined : new URL(baseUrl).origin;
  } catch {
    origin = undefined;
  }
  return { type: 'provider_deployment', id: origin === undefined || origin === 'null' ? publicModelId : `${publicModelId}@${origin}` };
}

function customModelMemberId(publicModelId: string, provider: string | undefined): string {
  return provider === undefined ? publicModelId : `${publicModelId}@${provider}`;
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new GatewayError('BadRequest', 'request body must be valid JSON');
  }
}

/**
 * `{ value }` takes the credential as given; `{ configuration }` takes a whole provider method. `{ jsonCredential }` takes
 * one JSON object as text, for a binding the catalogue reads as a JSON credential only, and holds no other field; a gateway
 * that predates it refuses it, having neither `value` nor `configuration`.
 */
function parseKeyValueBody(body: unknown): { value: string } | { jsonCredential: string } | { configuration: ConfigurationInput } {
  if (isObject(body)) {
    const json = body.jsonCredential;
    if (json !== undefined) {
      if (typeof json === 'string' && json !== '' && Buffer.byteLength(json) <= 8192 && Object.keys(body).length === 1) return { jsonCredential: json };
      throw new GatewayError('BadRequest', 'A jsonCredential write holds one JSON object as text of at most 8192 bytes, and no other field');
    }
    if (typeof body.value === 'string' && body.value !== '' && body.configuration === undefined) return { value: body.value };
    const configuration = body.configuration;
    if (body.value === undefined && isObject(configuration)) {
      const { method, settings, credentials } = configuration;
      if ((method === undefined || typeof method === 'string') && providerFieldValues(settings) && providerFieldValues(credentials)) {
        return { configuration: { ...(method === undefined ? {} : { method }), settings, credentials } };
      }
    }
  }
  throw new GatewayError('BadRequest', 'Supply a value or a provider configuration with settings and credentials');
}

function providerFieldValues(value: unknown): value is Readonly<Record<string, string>> {
  if (!isObject(value) || Array.isArray(value)) return false;
  const entries = Object.values(value);
  return entries.length <= 32 && entries.every((entry) => typeof entry === 'string' && entry.trim() !== '' && Buffer.byteLength(entry) <= 8192);
}

function readEnabled(body: unknown): boolean {
  if (!isObject(body) || typeof body['enabled'] !== 'boolean') {
    throw new GatewayError('BadRequest', 'body must be { "enabled": <boolean> }');
  }
  return body['enabled'];
}

function readSourceEditPatch(body: unknown): AdminSourceEditPatch {
  const fields = isObject(body) && !Array.isArray(body) ? Object.keys(body) : [];
  const record = body as Record<string, unknown>;
  if (
    fields.length === 0 ||
    fields.some((field) => !['enabled', 'listed', 'routing'].includes(field)) ||
    (record['enabled'] !== undefined && typeof record['enabled'] !== 'boolean') ||
    (record['listed'] !== undefined && typeof record['listed'] !== 'boolean')
  ) {
    throw new GatewayError('BadRequest', 'body must set at least one of { "enabled": <boolean>, "listed": <boolean>, "routing": { "providerOrder": [<provider id>] } | null }');
  }
  if (record['routing'] === undefined || record['routing'] === null) return record as AdminSourceEditPatch;
  try {
    return { ...record, routing: narrowAdminSourceRouting(record['routing']) } as AdminSourceEditPatch;
  } catch (error) {
    throw new GatewayError('BadRequest', error instanceof Error ? error.message : 'invalid source edit routing');
  }
}

function contentStatus(code: number): ContentfulStatusCode {
  return isContentfulStatusCode(code) ? code : 500;
}
function isContentfulStatusCode(code: number): code is ContentfulStatusCode {
  return Number.isInteger(code) && code >= 100 && code <= 599;
}
