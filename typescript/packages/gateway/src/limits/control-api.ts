// The foundation's `/control/v1` limits routes: budgets, pricing and spend.
//
// Every route sits behind the single gate, which has resolved the principal
// and authorized the row's resource; the extractors below are what it
// authorizes against. Budgets are written through `AccessService.mutate` as
// that principal, so the workspaces `authorizeBudgetWrite` ceilings hold (a
// delete counts as infinity) and each write is one audited `budget.*` event;
// price overrides are `price_override.*` events. Every amount a response
// carries goes through the workspaces `redactMoney` for the reader and the
// scope it belongs to, so a scope the reader may not see money for shows none.

import { createHash, randomUUID } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { GatewayError } from '@tokedex/engine';
import { SpendFloorError, spendWindowStart, type ObservabilityWriteStore, type SpendCounter, type SpendCountersRequest, type SpendModelCounter, type SpendModelCountersRequest, type SpendScope, type SpendSettlement, type SpendUnpricedGroup } from '@tokedex/ports';
import {
  AccessApiError,
  BUDGET_WINDOWS,
  ORG_SCOPE_ID,
  auditActorFor,
  describeError,
  invalid,
  isBudgetOnLimit,
  isBudgetWindow,
  isEntityId,
  isRecord,
  isoOrNull,
  jsonBody,
  keyResource,
  liveAssignmentsOf,
  moneyOf,
  newEntityId,
  onlyFields,
  parseUsdAmount,
  principalUserId,
  scopeFilterAdmits,
  scopeFilterFor,
  send,
  withBaseline,
  type AuthzResource,
  type BudgetAlertRecipient,
  type BudgetDefinition,
  type BudgetStatus,
  type BudgetTarget,
  type ControlPrincipal,
  type EntityId,
  type MoneyView,
  type ScopeFilterResult,
  type SpendReader,
} from '../access/contract/index.js';
import { gateDecision, type GateResourceResolvers } from '../access/control-gate.js';
import type { AccessModel } from '../access/snapshot-builder.js';
import type { AccessService } from '../access/service.js';
import type { AccessTx } from '../access/contract/tx.js';
import { budgetReadResource, budgetResource, deniedModelsIn, keyWorkspace, personalKeyHolder, redactMoney, workspaceRolesOf, type DeploymentPrice } from '../access/workspaces/index.js';
import type { ControllerCatalogue } from '../control-plane/controller.js';
import { FREE_PRICE, HOSTED_TOOLS, compilePriceCard, isFreeCard, parsePriceCardInput, pricesHostedTools, type PriceCardInput } from '@tokedex/provider-configuration/pricing';
import { modelDenied } from '../auth/access-types.js';
import { pricesFor } from '../pricing/price-usage.js';
import { budgetScope, creditBeyondCounted } from './limits-tx.js';
import {
  BUDGET_KIND,
  DEFAULT_ALERT_THRESHOLDS,
  LIMITS_NAMESPACE,
  PRICE_OVERRIDE_KIND,
  LimitsEntityError,
  parseAlertRecipients,
  parseBudgetBody,
  parseBudgetTarget,
  parsePriceOverrideId,
  priceOverrideId,
  type PriceOverride,
} from './entities.js';
import { evaluateBudget, windowEndMs } from './gate.js';
import { PLAYGROUND_BUDGET_ID } from './snapshot.js';
import type { LimitsRuntime } from './runtime.js';
import { UNPRICED_SETTLEMENT_RETENTION_MS } from './ledger.js';
import { repriceKey, repriceUnpriced, traceCostsOf, type RepriceOutcome, type RepriceSources } from './reprice.js';
import { defaultBinds, orgDefaultReplacedIn } from './budget-resolution.js';
import { ORG_SCOPE, applicableOn, limitScopeOf, percentOf, scopeResource, targetScope } from './budget-evaluation.js';

const MAX_SERIES_POINTS = 400;
const MAX_SETTLEMENTS = 200;
/** How long pricing earlier calls waits for this replica's queued settlements to be written. */
const QUEUED_WAIT_MS = 2_000;
const MAX_MEMBERS = 200;

export interface LimitsControlOptions {
  readonly service: AccessService;
  readonly limits: LimitsRuntime;
  readonly catalogue: () => ControllerCatalogue | undefined;
  readonly now: () => number;
  /** Where calls priced after the fact get their trace cost; absent without an observability store. */
  readonly traces?: () => Pick<ObservabilityWriteStore, 'fillCosts'> | undefined;
  readonly warn?: (message: string) => void;
  /**
   * Runs in the commit that deletes a person's budget: the group default
   * budget their pushed groups give them there is written again at once,
   * so deleting a budget never leaves them uncapped until the next push.
   */
  readonly afterPersonBudgetRemoved?: (tx: AccessTx, userId: string) => void;
}

export interface LimitsControlApi {
  /** Registers the routes on the `/control/v1` app. */
  register(app: Hono): void;
  /**
   * A create (`budget_body`) is authorized as its target's write resource, a
   * read (`budget_read`) as `budgetReadResource`.
   */
  readonly resources: GateResourceResolvers<'budget' | 'budget_body' | 'budget_read' | 'price_override' | 'query'>;
  /** `WorkspaceRouteContext.spend`: scoped and redacted for the request's principal. */
  spendReader(c: Context): SpendReader;
  /** `WorkspaceRouteContext.deploymentPrices`: each deployment's price as `GET /pricing` gives it, without where it comes from. */
  deploymentPrices(): (deploymentId: string) => DeploymentPrice | undefined;
}

function parseLimit(raw: unknown, param: string): number {
  const text = isRecord(raw) ? raw['amount'] : raw;
  if (isRecord(raw)) onlyFields(raw, ['amount', 'currency']);
  if (isRecord(raw) && raw['currency'] !== undefined && raw['currency'] !== 'USD') throw invalid(`${param}.currency`, 'budgets are in USD');
  const nano = typeof text === 'string' ? parseUsdAmount(text) : undefined;
  if (nano === undefined || nano < 1) throw invalid(param, `${param} is a USD amount as a decimal string, such as "50" or "12.50"`);
  return nano;
}

function parseThresholds(raw: unknown): readonly number[] {
  if (!Array.isArray(raw)) throw invalid('alertThresholds', 'alertThresholds is an array of percentages');
  return raw as number[];
}

function recipientsOf(raw: unknown, target: BudgetTarget): readonly BudgetAlertRecipient[] {
  try {
    return parseAlertRecipients(raw, target);
  } catch (error) {
    translate(error);
  }
}

function parseNote(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== 'string') throw invalid('note', 'note is a string or null');
  return raw;
}

function translate(error: unknown): never {
  if (error instanceof LimitsEntityError) throw invalid(error.param, error.message);
  throw error;
}

/** What a spend read names: one scope, or one request's settlements. */
type SpendTarget = { readonly kind: 'scope'; readonly scope: SpendScope } | { readonly kind: 'request'; readonly requestId: string };

const SPEND_TARGET_PARAMS = ['keyId', 'userId', 'workspaceId', 'scopeKind', 'requestId'] as const;
const SPEND_TARGET_HINT = 'name exactly one of keyId, userId, workspaceId, scopeKind (with scopeId) or requestId';

/**
 * The one scope or request id a spend read names, parsed alike for the gate's
 * `query` extractor and for the handler, so what the gate authorizes is what
 * the handler reads. Naming two is refused, never resolved by precedence: a
 * reader authorized on its own user must not read another scope beside it.
 */
function spendTarget(query: URLSearchParams): SpendTarget {
  const named = SPEND_TARGET_PARAMS.filter((param) => query.get(param) !== null);
  if (named.length !== 1) throw invalid(named[1] ?? 'scopeKind', SPEND_TARGET_HINT);
  const param = named[0]!;
  const value = query.get(param)!;
  const scopeId = query.get('scopeId');
  if (param !== 'scopeKind' && scopeId !== null) throw invalid('scopeId', `scopeId goes with scopeKind; ${SPEND_TARGET_HINT}`);
  if (param === 'requestId') {
    if (value === '') throw invalid('requestId', 'requestId names one request');
    return { kind: 'request', requestId: value };
  }
  if (param !== 'scopeKind') {
    if (value === '') throw invalid(param, `${param} names one ${param.slice(0, -2)}`);
    return { kind: 'scope', scope: { kind: param === 'keyId' ? 'key' : param === 'userId' ? 'user' : 'workspace', id: value } };
  }
  if (value === 'org') {
    if (scopeId !== null && scopeId !== ORG_SCOPE_ID) throw invalid('scopeId', 'the org scope has no other id');
    return { kind: 'scope', scope: ORG_SCOPE };
  }
  if (value !== 'key' && value !== 'user' && value !== 'workspace') throw invalid('scopeKind', 'scopeKind is key, user, workspace or org');
  if (scopeId === null || scopeId === '') throw invalid('scopeId', `name the ${value} with scopeId`);
  return { kind: 'scope', scope: { kind: value, id: scopeId } };
}

function sameScope(left: SpendScope | undefined, right: SpendScope): boolean {
  return left !== undefined && left.kind === right.kind && left.id === right.id;
}

/**
 * Where a budget counts from: its calendar window, its creation (a `total`
 * budget on one scope takes a baseline then), or, for a lifetime default,
 * each member's whole lifetime. A default binds members that do not exist yet
 * and has no one counter to take a baseline from at creation, so it counts
 * what every member has spent since its first call, as the gate reads it.
 */
function countingOf(budget: BudgetDefinition): 'window' | 'since_creation' | 'member_lifetime' {
  if (budget.window !== 'total') return 'window';
  return budget.target.kind === 'each' ? 'member_lifetime' : 'since_creation';
}

/** A budget that reaches a workspace from the organisation: its own, its per-key default, or a person's or a model's across it. */
function inheritedFromOrg(target: BudgetTarget): boolean {
  return target.kind === 'org' || ((target.kind === 'each' || target.kind === 'user' || target.kind === 'model') && target.within === undefined);
}

/**
 * The store would not take an adjustment's settlement because another
 * request got there first: it made this very adjustment (one Idempotency-Key
 * sent twice at once, perhaps to two replicas), or it moved the counter so
 * the credit no longer fits (`floor`). Thrown from the durable write, so the
 * change is journaled as the write conflict it lost, never committed; the
 * route then answers what the losing request would have heard had it come
 * second.
 */
class AdjustmentPreempted extends GatewayError {
  readonly floor: SpendFloorError | undefined;
  constructor(floor?: SpendFloorError) {
    super('Conflict', floor === undefined ? 'a concurrent request made this adjustment first' : 'a concurrent change left less counted than the credit gives back');
    this.name = 'AdjustmentPreempted';
    this.floor = floor;
  }
}

/** How many counters a members read scans, at most, to find the members it shows. */
const MEMBER_SCAN_PAGE = 500;
const MEMBER_SCAN_PAGES = 20;

export function createLimitsControlApi(options: LimitsControlOptions): LimitsControlApi {
  const { service, limits } = options;
  const clock = options.now;
  const ledger = limits.ledger;
  const spend = limits.spend;
  const warn = options.warn ?? ((message: string) => console.warn(message));

  /** What calls are priced by now: the sources a live request reads, overrides included. */
  function repriceSources(catalogue: ControllerCatalogue | undefined): RepriceSources {
    const pricer = limits.gate.pricerFor(limits.gate.priceSnapshot({ deploymentPrices: catalogue?.deploymentPrices, catalogue: catalogue?.prices }));
    const deployments = new Map((catalogue?.deployments ?? []).map((deployment) => [deployment.deploymentId, deployment]));
    // A historical model-only id may now name several members; its recorded provider and upstream model disambiguate.
    const legacy = new Map((catalogue?.deployments ?? []).flatMap((deployment) => deployment.legacyDeploymentId === undefined ? []
      : [[JSON.stringify([deployment.legacyDeploymentId, deployment.provider, deployment.model]), deployment] as const]));
    return { pricer, deploymentOf: (deploymentId, recorded) => deployments.get(deploymentId)
      ?? legacy.get(JSON.stringify([deploymentId, recorded.provider, recorded.model])), at: clock() };
  }

  /** The cost priced calls add to their traces; a trace store that fails to take it leaves them partial, never the spend. */
  async function fillTraceCosts(repriced: Parameters<typeof traceCostsOf>[0]): Promise<void> {
    const traces = options.traces?.();
    if (traces === undefined) return;
    try {
      await traces.fillCosts(await traceCostsOf(repriced, (requestId) => spend.settlements({ requestId, limit: MAX_SETTLEMENTS })));
    } catch (error) {
      warn(`[tokedex] calls priced after the fact kept their spend, but their traces could not take the cost: ${describeError(error)}`);
    }
  }

  function budgetById(id: string, model: AccessModel = service.model()): BudgetDefinition | undefined {
    const entity = model.entities.get(`${LIMITS_NAMESPACE}/${BUDGET_KIND}/${id}`);
    return entity === undefined ? undefined : parseBudgetBody(entity.id, entity.body);
  }

  /** What a principal may see of money for one scope (`redactMoney`). */
  function view(principal: ControlPrincipal, scope: SpendScope): MoneyView {
    return redactMoney(principal, scope, service.model().snapshot.workspaces, clock());
  }

  /**
   * What a budget is read as for this reader (`budgetReadResource`). A key's
   * own is resolved from its access record alone: a config virtual key has
   * none, so a budget on one stays the install's to read, as the key is.
   */
  function readResource(budget: BudgetDefinition, principal: ControlPrincipal, model: AccessModel): AuthzResource {
    const owner = budget.target.kind === 'key' ? model.records.get(budget.target.id)?.owner : undefined;
    return budgetReadResource(budget.target, owner === undefined ? undefined : keyResource(owner), principal);
  }

  /** The same rows a read of each would admit, so a list never shows what a single read refuses. */
  function readFilter(c: Context, permission: 'spend.read' | 'budgets.read'): (resource: AuthzResource | undefined) => boolean {
    const principal = gateDecision(c).principal;
    if (principal.kind === 'master') return (resource) => resource !== undefined;
    const filter: ScopeFilterResult = scopeFilterFor(withBaseline(principal.grants), permission, principalUserId(principal));
    return (resource) => resource !== undefined && scopeFilterAdmits(filter, resource);
  }

  // ── Views ──────────────────────────────────────────────────────────────────

  function progressOf(budget: BudgetDefinition, scope: SpendScope, moneyView: MoneyView, now: number) {
    const evaluated = evaluateBudget(applicableOn(budget, scope), ledger, now);
    const percent = percentOf(evaluated.spentNanoUsd, budget.limitNanoUsd);
    const warnAt = [...budget.alertThresholds].filter((threshold) => threshold < 100).pop() ?? 75;
    return {
      spent: moneyOf(evaluated.spentNanoUsd, moneyView),
      remaining: moneyOf(evaluated.remainingNanoUsd, moneyView),
      percent: moneyView.mode === 'hidden' ? null : percent,
      state: evaluated.exhausted ? 'exceeded' : percent >= warnAt ? 'warning' : 'ok',
      windowStart: isoOrNull(evaluated.windowStart),
      resetsAt: isoOrNull(evaluated.resetsAt),
      asOf: isoOrNull(now),
    };
  }

  /** Read for one workspace, each row also says whether it reaches the workspace through the organisation. */
  function budgetView(budget: BudgetDefinition, principal: ControlPrincipal, now: number, forWorkspace = false): Record<string, unknown> {
    const scope = targetScope(budget.target);
    const moneyView = view(principal, limitScopeOf(budget));
    return {
      object: 'budget',
      id: budget.budgetId,
      target: budget.target,
      ...(forWorkspace ? { inherited: inheritedFromOrg(budget.target) } : {}),
      window: budget.window,
      limit: moneyOf(budget.limitNanoUsd, moneyView),
      unknownPrice: budget.unknownPrice,
      // `alert`: it raises its alerts and refuses nothing.
      onLimit: budget.onLimit,
      // Whether it replaces the defaults for its member and window, or, written
      // under a delegate's ceiling, binds beside them.
      overridesDefaults: budget.overridesDefaults,
      alertThresholds: budget.alertThresholds,
      // Who its alerts are shown to unread: anyone else who may see it finds them read.
      alertRecipients: budget.alertRecipients,
      // A reader shown no amounts for the scope is shown no note either: the
      // operator's words about a budget often name its size.
      note: moneyView.mode === 'raw' ? budget.note : null,
      // A `total` budget on one scope counts from its creation, not from the
      // scope's first spend; a lifetime default, from each member's first.
      counting: countingOf(budget),
      countsFrom: countingOf(budget) === 'since_creation' ? isoOrNull(budget.createdAt) : null,
      createdAt: isoOrNull(budget.createdAt),
      updatedAt: isoOrNull(budget.updatedAt),
      ...(scope === undefined ? {} : { progress: progressOf(budget, scope, moneyView, now) }),
    };
  }

  function overrideView(override: PriceOverride): Record<string, unknown> {
    const resolved = parsePriceCardInput(override.price);
    return {
      object: 'price_override',
      id: priceOverrideId(override.provider, override.model),
      provider: override.provider,
      model: override.model,
      price: resolved,
      free: isFreeCard(compilePriceCard(resolved)),
      note: override.note,
      updatedAt: isoOrNull(override.updatedAt),
    };
  }

  // ── Extractors ─────────────────────────────────────────────────────────────

  const resources: LimitsControlApi['resources'] = {
    budget: ({ params, model }) => {
      const budget = isEntityId('bud', params['budgetId'] ?? '') ? budgetById(params['budgetId']!, model) : undefined;
      return budget === undefined ? undefined : budgetResource(budget.target);
    },
    budget_read: ({ params, model, principal }) => {
      const budget = isEntityId('bud', params['budgetId'] ?? '') ? budgetById(params['budgetId']!, model) : undefined;
      return budget === undefined ? undefined : readResource(budget, principal, model);
    },
    budget_body: ({ body }) => {
      const raw = isRecord(body) ? body['target'] : undefined;
      try {
        return budgetResource(parseBudgetTarget(raw));
      } catch (error) {
        // A malformed target is a 400 for every writer, as for any other
        // create: judged as the install, a scoped writer would be told it
        // lacks a permission instead.
        return translate(error);
      }
    },
    // Overrides are install-wide (pricing permissions are never scoped); an unknown one is 404.
    price_override: ({ params, model }) => {
      const key = parsePriceOverrideId(params['overrideId'] ?? '');
      if (key === undefined) return undefined;
      return model.entities.has(`${LIMITS_NAMESPACE}/${PRICE_OVERRIDE_KIND}/${priceOverrideId(key.provider, key.model)}`) ? {} : undefined;
    },
    // Exactly what the spend handlers read (`spendTarget`), so no parameter
    // the gate did not authorize can steer the read.
    query: ({ query, model }) => {
      const target = spendTarget(query);
      // A request's settlements name no one scope: install-wide readers only.
      return target.kind === 'request' ? {} : scopeResource(target.scope, model);
    },
  };

  // ── Spend reads for the workspaces routes ──────────────────────────────────

  function spendReader(c: Context): SpendReader {
    const principal = gateDecision(c).principal;
    const spendVisible = readFilter(c, 'spend.read');
    const budgetsVisible = readFilter(c, 'budgets.read');
    const reads = (scope: SpendScope, model: AccessModel = service.model()): boolean => spendVisible(scopeResource(scope, model)) && view(principal, scope).mode !== 'hidden';
    const shown = <T extends { readonly scope: SpendScope; readonly spentNanoUsd: number }>(rows: readonly T[]): T[] => {
      const model = service.model();
      return rows.flatMap((row) => (reads(row.scope, model) ? [{ ...row, spentNanoUsd: Math.max(0, row.spentNanoUsd) }] : []));
    };
    return {
      money: (scope) => view(principal, scope),
      reads: (scope) => reads(scope),
      counters: async (request: SpendCountersRequest): Promise<readonly SpendCounter[]> => shown(await spend.counters(request)),
      modelCounters: async (request: SpendModelCountersRequest): Promise<readonly SpendModelCounter[]> => shown(await spend.modelCounters(request)),
      budgets: async (targets) => {
        const model = service.model();
        const now = clock();
        const wanted = new Set(targets.map((target) => JSON.stringify(parseBudgetTarget(target))));
        const statuses: BudgetStatus[] = [];
        for (const budget of model.limitsRecords.budgets) {
          if (!wanted.has(JSON.stringify(budget.target))) continue;
          if (!budgetsVisible(readResource(budget, principal, model))) continue;
          if (view(principal, limitScopeOf(budget)).mode === 'hidden') continue;
          const scope = targetScope(budget.target);
          const counter = scope === undefined ? 0 : Math.max(0, ledger.spent(scope, budget.window, now) - (budget.window === 'total' ? budget.baselineNanoUsd : 0));
          statuses.push({ definition: budget, windowStart: spendWindowStart(budget.window, now), spentNanoUsd: counter, effectiveLimitNanoUsd: budget.limitNanoUsd });
        }
        return statuses;
      },
    };
  }

  // ── Routes ─────────────────────────────────────────────────────────────────

  function mutateOptions() {
    return { requestId: randomUUID() };
  }

  let adjusting: Promise<unknown> = Promise.resolve();
  function oneAdjustmentAtATime<T>(work: () => Promise<T>): Promise<T> {
    const next = adjusting.then(work, work);
    adjusting = next.catch(() => undefined);
    return next;
  }

  function budgetAudit(verb: 'create' | 'update' | 'delete' | 'adjust', budget: Pick<BudgetDefinition, 'budgetId' | 'target'>, changedFields?: readonly string[]) {
    return {
      action: `budget.${verb}`,
      resource: { type: 'budget', id: budget.budgetId },
      scope: { workspaceId: budgetResource(budget.target).workspaceId ?? null },
      ...(changedFields === undefined ? {} : { changedFields }),
    };
  }

  /**
   * Whether a budget binds requests made in a workspace: the organisation's
   * and its per-key default, the workspace's own and its per-key default, the
   * budget of a key that sits there, a person's, within the workspace or
   * across the organisation for someone who holds a role or a personal key
   * there (the keys a person is charged for), and a model's, within the
   * workspace or across the organisation for a model the workspace may call.
   * The organisation's per-key default is left out where the workspace's own
   * default replaces it, as the gate leaves it out.
   */
  function appliesInWorkspace(budget: BudgetDefinition, workspaceId: string, model: AccessModel, now: number): boolean {
    const target = budget.target;
    if (target.kind === 'org') return true;
    if (target.kind === 'each') {
      if (target.within !== undefined) return target.within.id === workspaceId;
      return !orgDefaultReplacedIn(model.snapshot.limits, workspaceId, budget.window);
    }
    if (target.kind === 'workspace') return target.id === workspaceId;
    if (target.kind === 'user') {
      if (target.within !== undefined) return target.within.id === workspaceId;
      return workspaceRolesOf(liveAssignmentsOf(model.snapshot.workspaces, target.id, now)).has(workspaceId)
        || [...model.records.values()].some((record) => record.status !== 'revoked' && record.type === 'inference' && personalKeyHolder(record) === target.id && keyWorkspace(record) === workspaceId);
    }
    if (target.kind === 'model') {
      if (target.within !== undefined) return target.within.id === workspaceId;
      return !modelDenied(deniedModelsIn(model.snapshot.workspaces, workspaceId), target.id);
    }
    return model.records.get(target.id)?.owner.workspaceId === workspaceId;
  }

  function register(app: Hono): void {
    app.get('/budgets', (c) => {
      const decision = gateDecision(c);
      const principal = decision.principal;
      const query = new URL(c.req.url).searchParams;
      const model = service.model();
      const now = clock();
      const filter = decision.listFilter ?? { kind: 'none' as const };
      const targetKind = query.get('targetKind');
      const targetId = query.get('targetId');
      const window = query.get('window');
      const state = query.get('state');
      const workspaceId = query.get('workspaceId');
      if (window !== null && !isBudgetWindow(window)) throw invalid('window', 'window is day, week, month or total');
      const data = model.limitsRecords.budgets
        .filter((budget) => scopeFilterAdmits(filter, readResource(budget, principal, model)))
        .filter((budget) => workspaceId === null || appliesInWorkspace(budget, workspaceId, model, now))
        .filter((budget) => targetKind === null || budget.target.kind === targetKind)
        .filter((budget) => targetId === null || (budget.target.kind !== 'org' && budget.target.kind !== 'each' && budget.target.id === targetId))
        .filter((budget) => window === null || budget.window === window)
        .sort((left, right) => (left.budgetId < right.budgetId ? 1 : -1))
        .map((budget) => budgetView(budget, principal, now, workspaceId !== null))
        .filter((row) => state === null || (row['progress'] as { state?: string } | undefined)?.state === state);
      return send(c, { object: 'list', data, ledger: ledgerState() });
    });

    app.post('/budgets', async (c) => {
      const principal = gateDecision(c).principal;
      const body = await jsonBody(c);
      onlyFields(body, ['target', 'window', 'limit', 'unknownPrice', 'onLimit', 'alertThresholds', 'alertRecipients', 'note']);
      let target: BudgetTarget;
      try {
        target = parseBudgetTarget(body['target']);
      } catch (error) {
        translate(error);
      }
      // A model budget names a model a key may name: one the gateway serves no key could ever spend on.
      if (target.kind === 'model' && options.catalogue()?.accepts(target.id) === false) {
        throw new AccessApiError('not_found', `no model ${target.id} is served here`, { param: 'target.id' });
      }
      const window = body['window'];
      if (!isBudgetWindow(window)) throw invalid('window', 'window is day, week, month or total');
      const unknownPrice = body['unknownPrice'] ?? 'block';
      if (unknownPrice !== 'block' && unknownPrice !== 'allow') throw invalid('unknownPrice', 'unknownPrice is block (the default) or allow');
      const onLimit = body['onLimit'] ?? 'refuse';
      if (!isBudgetOnLimit(onLimit)) throw invalid('onLimit', 'onLimit is refuse (the default) or alert');
      const draft = {
        target,
        window,
        limitNanoUsd: parseLimit(body['limit'], 'limit'),
        unknownPrice,
        onLimit,
        alertThresholds: body['alertThresholds'] === undefined ? DEFAULT_ALERT_THRESHOLDS : parseThresholds(body['alertThresholds']),
        ...(body['alertRecipients'] === undefined ? {} : { alertRecipients: recipientsOf(body['alertRecipients'], target) }),
        note: body['note'] === undefined ? null : parseNote(body['note']),
      } as const;
      const budgetId = newEntityId('bud', clock());
      await service.mutate(principal, {
        ...budgetAudit('create', { budgetId, target }, ['budgetLimit', 'unknownPrice', 'onLimit', 'alertThresholds', 'alertRecipients']),
        plan: (tx) => tx.budgets.put(draft, { newId: budgetId }),
      }, mutateOptions());
      const created = budgetById(budgetId);
      if (created === undefined) throw new AccessApiError('not_found', `no budget ${budgetId}`);
      return send(c, budgetView(created, principal, clock()), 201);
    });

    app.get('/budgets/:budgetId', (c) => {
      const budget = budgetById(c.req.param('budgetId'));
      if (budget === undefined) throw new AccessApiError('not_found', 'not found');
      return send(c, budgetView(budget, gateDecision(c).principal, clock()));
    });

    app.patch('/budgets/:budgetId', async (c) => {
      const principal = gateDecision(c).principal;
      const before = budgetById(c.req.param('budgetId'));
      if (before === undefined) throw new AccessApiError('not_found', 'not found');
      const body = await jsonBody(c);
      if (body['target'] !== undefined || body['window'] !== undefined) throw invalid(body['target'] !== undefined ? 'target' : 'window', 'a budget\'s target and window cannot change; create a new budget and delete this one');
      onlyFields(body, ['limit', 'unknownPrice', 'onLimit', 'alertThresholds', 'alertRecipients', 'note']);
      const changed: string[] = [];
      const limitNanoUsd = body['limit'] === undefined ? before.limitNanoUsd : parseLimit(body['limit'], 'limit');
      if (limitNanoUsd !== before.limitNanoUsd) changed.push('budgetLimit');
      const unknownPrice = body['unknownPrice'] ?? before.unknownPrice;
      if (unknownPrice !== 'block' && unknownPrice !== 'allow') throw invalid('unknownPrice', 'unknownPrice is block or allow');
      if (unknownPrice !== before.unknownPrice) changed.push('unknownPrice');
      const onLimit = body['onLimit'] ?? before.onLimit;
      if (!isBudgetOnLimit(onLimit)) throw invalid('onLimit', 'onLimit is refuse or alert');
      if (onLimit !== before.onLimit) changed.push('onLimit');
      const alertThresholds = body['alertThresholds'] === undefined ? before.alertThresholds : parseThresholds(body['alertThresholds']);
      if (JSON.stringify(alertThresholds) !== JSON.stringify(before.alertThresholds)) changed.push('alertThresholds');
      const alertRecipients = body['alertRecipients'] === undefined ? before.alertRecipients : recipientsOf(body['alertRecipients'], before.target);
      if (JSON.stringify(alertRecipients) !== JSON.stringify(before.alertRecipients)) changed.push('alertRecipients');
      const note = body['note'] === undefined ? before.note : parseNote(body['note']);
      // A no-op writes nothing and journals nothing, as the key routes' no-ops do.
      if (changed.length === 0 && note === before.note) return send(c, budgetView(before, principal, clock()));
      await service.mutate(principal, {
        ...budgetAudit('update', before, changed.length === 0 ? ['budgetLimit'] : changed),
        plan: (tx) => tx.budgets.put({ budgetId: before.budgetId, target: before.target, window: before.window, limitNanoUsd, unknownPrice, onLimit, alertThresholds, alertRecipients, note }),
      }, mutateOptions());
      const after = budgetById(before.budgetId);
      if (after === undefined) throw new AccessApiError('not_found', 'not found');
      return send(c, budgetView(after, principal, clock()));
    });

    app.delete('/budgets/:budgetId', async (c) => {
      const principal = gateDecision(c).principal;
      const before = budgetById(c.req.param('budgetId'));
      if (before === undefined) throw new AccessApiError('not_found', 'not found');
      await service.mutate(principal, {
        ...budgetAudit('delete', before, ['budgetLimit']),
        plan: (tx) => {
          tx.budgets.remove(before.budgetId);
          if (before.target.kind === 'user') options.afterPersonBudgetRemoved?.(tx, before.target.id);
        },
      }, mutateOptions());
      // Counters are facts: the spend the budget watched stays, and a new budget on the scope sees it.
      return send(c, { object: 'budget', id: before.budgetId, deleted: true });
    });

    // A signed correction to the counter a budget reads, in the budget's
    // window: a credit lifts every budget on that scope, which is why the row
    // is install-wide. Whoever may write the budget may correct it
    // (`authorizeBudgetWrite`), and a credit can give back no more than the
    // budget has counted, so no counter is driven below where the budget
    // reads from and nothing hides a credit.
    // The ledger's write is the change itself: it is made durable inside the
    // audited change, after the journal's intent and before its committed
    // event, so the journal never says committed, nor the caller hears 201,
    // for an adjustment a crash could still lose; a write that fails is
    // journaled failed and applies nothing. The intent names the settlement
    // (`correlationId`), so a restart between the write and the committed
    // event reconciles by whether the ledger holds it. A caller that may
    // retry sends `Idempotency-Key`: the settlement is then keyed by it (with
    // who sent it, the budget and the member), and a retry after a lost
    // answer finds the adjustment made and answers it again, applying nothing.
    // A credit is judged twice: against this replica's view first, for a
    // quick refusal, and then by the spend store itself, against what it
    // holds, under the counter's lock and in the same transaction as the
    // write (a floor at the budget's baseline). With a shared database that
    // second judgement is the one that counts: two credits sent to two
    // replicas at once, or to a replica whose view has not yet seen the
    // other's, cannot both give back the same spend. Adjustments also run
    // one at a time on a replica, so the second's quick check sees the first.
    // A correction is worked out from what one window counted, so a caller
    // may name that window (`windowStart`, as the budget's progress shows
    // it): the adjustment then lands in it or nowhere, judged again in the
    // write, since the window may turn between the two. A retry of one
    // already made is still answered as the first was, after it has ended.
    app.post('/budgets/:budgetId/adjustments', async (c) => {
      const principal = gateDecision(c).principal;
      const budget = budgetById(c.req.param('budgetId'));
      if (budget === undefined) throw new AccessApiError('not_found', 'not found');
      const body = await jsonBody(c);
      onlyFields(body, ['amount', 'reasonCode', 'memberId', 'windowStart']);
      const named = body['windowStart'];
      const windowStart = named === undefined ? undefined : typeof named === 'string' ? Date.parse(named) : Number.NaN;
      if (windowStart !== undefined && !Number.isFinite(windowStart)) throw invalid('windowStart', 'windowStart is an ISO time: the start of the window the adjustment is for, as the budget\'s progress.windowStart shows it');
      /** Whether an adjustment made at `at` lands in the window the request names, if it names one. */
      const inNamedWindow = (at: number) => windowStart === undefined || spendWindowStart(budget.window, at) === windowStart;
      const windowEnded = () => new AccessApiError('budget_window_ended', 'the window this adjustment names has ended, so nothing was adjusted; read the budget again and send it for the window it counts now', { param: 'windowStart' });
      const raw = typeof body['amount'] === 'string' ? body['amount'] : '';
      const magnitude = parseUsdAmount(raw.startsWith('-') ? raw.slice(1) : raw);
      if (magnitude === undefined || magnitude === 0) throw invalid('amount', 'amount is a non-zero USD decimal string; negative credits spend back');
      const amount = raw.startsWith('-') ? -magnitude : magnitude;
      const reasonCode = body['reasonCode'];
      if (reasonCode !== 'correction' && reasonCode !== 'grant' && reasonCode !== 'refund') throw invalid('reasonCode', 'reasonCode is correction, grant or refund');
      const memberId = body['memberId'];
      let scope: SpendScope;
      if (budget.target.kind === 'each') {
        if (typeof memberId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(memberId)) throw invalid('memberId', 'a default budget is adjusted for one member: name it with memberId');
        scope = { kind: 'key', id: memberId };
      } else {
        if (memberId !== undefined) throw invalid('memberId', 'only a default budget has members');
        scope = budgetScope(budget.target);
      }
      const idempotencyKey = c.req.header('idempotency-key');
      if (idempotencyKey !== undefined && !/^[\x21-\x7e]{1,255}$/.test(idempotencyKey)) throw invalid('Idempotency-Key', 'Idempotency-Key is 1 to 255 printable characters');
      const actor = auditActorFor(principal);
      const settlementId = idempotencyKey === undefined
        ? `adj:${newEntityId('bud', clock()).slice('bud_'.length)}`
        : `adj:${createHash('sha256').update([actor.kind, actor.publicId ?? '', budget.budgetId, scope.kind, scope.id, idempotencyKey].join('\n')).digest('hex').slice(0, 40)}`;
      const answer = (applied: number) => {
        const shown = moneyOf(Math.abs(applied), view(principal, scope));
        return send(c, {
          object: 'budget_adjustment',
          id: settlementId,
          budgetId: budget.budgetId,
          scope,
          window: budget.window,
          amount: shown === null ? null : { ...shown, amount: `${applied < 0 ? '-' : ''}${shown.amount}` },
          reasonCode,
        }, 201);
      };
      /** The adjustment this settlement id names, if the ledger holds it. */
      const stored = async (): Promise<SpendSettlement | undefined> =>
        (await spend.settlements({ requestId: settlementId, limit: 1 })).find((entry) => entry.settlementId === settlementId);
      /** The adjustment a retry's key already made. */
      const made = async (): Promise<SpendSettlement | undefined> => (idempotencyKey === undefined ? undefined : stored());
      const replay = (earlier: SpendSettlement): Response => {
        if (earlier.costNanoUsd !== amount || earlier.reasonCode !== reasonCode || !inNamedWindow(earlier.admittedAt)) {
          throw new AccessApiError('unique_conflict', 'this Idempotency-Key already made a different adjustment of this budget', { param: 'Idempotency-Key' });
        }
        return answer(earlier.costNanoUsd);
      };
      return oneAdjustmentAtATime(async () => {
        const earlier = await made();
        if (earlier !== undefined) return replay(earlier);
        if (!inNamedWindow(clock())) throw windowEnded();
        const applicable = applicableOn(budget, scope);
        const counted = evaluateBudget(applicable, ledger, clock()).spentNanoUsd;
        try {
          await service.mutate(principal, {
            ...budgetAudit('adjust', budget),
            correlationId: settlementId,
            plan: (tx) => {
              tx.budgets.authorizeAdjustment(budget.budgetId, { amountNanoUsd: amount, countedNanoUsd: counted });
            },
            persist: async () => {
              const now = clock();
              if (!inNamedWindow(now)) throw windowEnded();
              let applied: boolean;
              try {
                applied = await ledger.settleDurably(
                  { settlementId, requestId: settlementId, kind: 'adjustment', admittedAt: now, settledAt: now, scopes: [scope], windows: [budget.window], costNanoUsd: amount, pricing: 'none', reasonCode },
                  // The counter may not end below where the budget counts from.
                  amount < 0 ? { floorNanoUsd: applicable.baselineNanoUsd } : undefined,
                );
              } catch (error) {
                if (error instanceof SpendFloorError) throw new AdjustmentPreempted(error);
                throw new AccessApiError('ledger_unavailable', `the spend ledger could not record the adjustment, so none was made: ${describeError(error)}`);
              }
              if (!applied) throw new AdjustmentPreempted();
            },
          }, mutateOptions());
        } catch (error) {
          if (!(error instanceof AdjustmentPreempted)) throw error;
          if (error.floor !== undefined) throw creditBeyondCounted(error.floor.spentNanoUsd - error.floor.floorNanoUsd);
          const winner = await stored();
          if (winner === undefined) throw new AccessApiError('unique_conflict', 'this Idempotency-Key already made an adjustment of this budget', { param: 'Idempotency-Key' });
          return replay(winner);
        }
        return answer(amount);
      });
    });

    app.get('/budgets/:budgetId/members', async (c) => {
      const principal = gateDecision(c).principal;
      const model = service.model();
      const budget = budgetById(c.req.param('budgetId'), model);
      if (budget === undefined) throw new AccessApiError('not_found', 'not found');
      const target = budget.target;
      if (target.kind !== 'each') throw invalid('budgetId', 'only a default (`each`) budget has members');
      const now = clock();
      const start = spendWindowStart(budget.window, now);
      const visible = readFilter(c, 'spend.read');
      // The members the gate holds to this default, by the gate's own rule.
      const snapshotLimits = model.snapshot.limits;
      const rule = snapshotLimits.defaults.find((candidate) => candidate.budgetId === budget.budgetId);
      // A default's members are keys; a key's container is its record's.
      const workspaceOf = (counter: SpendCounter): string | undefined =>
        model.records.get(counter.scope.id)?.owner.workspaceId ?? undefined;
      const binds = (counter: SpendCounter): boolean =>
        rule !== undefined
        && defaultBinds(snapshotLimits, rule, counter.scope, workspaceOf(counter))
        && visible(scopeResource(counter.scope, model));
      // Biggest spenders first, a page at a time, until enough members show:
      // the store orders and bounds the read, so its cost never grows with
      // every key and user the install has ever had.
      const members: SpendCounter[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MEMBER_SCAN_PAGES && members.length < MAX_MEMBERS; page += 1) {
        const read = await spend.query({
          scopeKind: 'key', window: budget.window, windowStartFrom: start, windowStartTo: start, orderBy: 'spent_desc', limit: MEMBER_SCAN_PAGE,
          ...(cursor === undefined ? {} : { cursor }),
        });
        for (const counter of read.counters) if (members.length < MAX_MEMBERS && binds(counter)) members.push(counter);
        if (read.nextCursor === undefined) break;
        cursor = read.nextCursor;
      }
      const data = members
        .map((counter) => {
          const moneyView = view(principal, counter.scope);
          const spent = counter.spentNanoUsd;
          return {
            scope: counter.scope,
            spent: moneyOf(spent, moneyView),
            remaining: moneyOf(Math.max(0, budget.limitNanoUsd - spent), moneyView),
            state: spent >= budget.limitNanoUsd ? 'exceeded' : 'ok',
            calls: counter.calls,
          };
        });
      return send(c, { object: 'list', budgetId: budget.budgetId, window: budget.window, windowStart: isoOrNull(start), resetsAt: isoOrNull(windowEndMs(budget.window, now)), data });
    });

    // ── Pricing ──────────────────────────────────────────────────────────────

    app.get('/pricing', async (c) => {
      const model = service.model();
      const byKey = new Map(model.limitsRecords.overrides.map((override) => [priceOverrideId(override.provider, override.model), override]));
      const catalogue = options.catalogue();
      const pricer = limits.gate.pricerFor(limits.gate.priceSnapshot({ deploymentPrices: catalogue?.deploymentPrices, catalogue: catalogue?.prices }));
      const facts = { at: clock() };
      const data = (catalogue?.deployments ?? []).map((deployment) => {
        const key = { provider: deployment.provider, providerApiId: deployment.providerApiId, model: deployment.model, deploymentId: deployment.deploymentId };
        const best = pricesFor(key, pricer, facts)[0];
        const listed = catalogue?.prices?.route(key);
        const override = byKey.get(priceOverrideId(deployment.provider, deployment.model));
        return {
          deploymentId: deployment.deploymentId,
          provider: deployment.provider,
          model: deployment.model,
          source: best?.source ?? null,
          version: best?.version ?? null,
          price: best?.input ?? null,
          free: best === undefined ? false : isFreeCard(best.card),
          catalogue: listed === undefined ? null : { price: listed.prices, sources: listed.sources },
          override: override === undefined ? null : overrideView(override),
        };
      });
      const unpriced = data.filter((row) => row.source === null).map((row) => row.deploymentId);
      const monthStart = spendWindowStart('month', clock());
      const org = (await spend.counters({ scopeKind: 'org', window: 'month', from: monthStart, to: monthStart }))[0];
      return send(c, {
        object: 'pricing',
        catalogueRevision: catalogue?.prices?.revision ?? null,
        coverage: { deployments: data.length, priced: data.length - unpriced.length, unpriced },
        month: { windowStart: isoOrNull(monthStart), calls: org?.calls ?? 0, unpricedCalls: org?.unpricedCalls ?? 0, estimatedCalls: org?.estimatedCalls ?? 0 },
        data,
        // Which deployments answer each id a key may name, so a price can be read by what keys call.
        models: (catalogue?.reach ?? []).map((reached) => ({ id: reached.id, kind: reached.kind, deploymentIds: [...reached.deploymentIds] })),
        overrides: [...byKey.values()].map(overrideView),
      });
    });

    /** What this replica has queued for the ledger, written now; a write that hangs is waited for at most `QUEUED_WAIT_MS`. */
    async function settleQueued(): Promise<void> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([ledger.flush(), new Promise<void>((resolve) => { timer = setTimeout(resolve, QUEUED_WAIT_MS); })]).finally(() => clearTimeout(timer));
    }

    /** As at settlement, only the winning card can cover the tools actually used. */
    const priceNow = (group: SpendUnpricedGroup, sources: RepriceSources) => {
      if (!group.hasUsage) return undefined;
      const best = pricesFor(repriceKey(group, sources), sources.pricer, { at: sources.at })[0];
      return best !== undefined && pricesHostedTools(best.card, HOSTED_TOOLS.filter((tool) => group.tools.includes(tool))) ? best : undefined;
    };

    // Calls recorded with no price, by upstream model: what a price set now
    // could still charge. Counts and tokens only, so `pricing.read` reads them.
    app.get('/pricing/unpriced', async (c) => {
      const rawSince = c.req.query('since');
      const since = rawSince === undefined ? undefined : Date.parse(rawSince);
      if (since !== undefined && !Number.isFinite(since)) throw invalid('since', 'since is an ISO time');
      const groups = await spend.unpricedUsage(since === undefined ? {} : { since: Math.max(0, Math.trunc(since)) });
      const catalogue = options.catalogue();
      const sources = repriceSources(catalogue);
      const byModel = new Map<string, typeof groups[number][]>();
      for (const group of groups) byModel.set(priceOverrideId(group.provider, group.model), [...(byModel.get(priceOverrideId(group.provider, group.model)) ?? []), group]);
      const data = [...byModel.values()].map((held) => {
        const first = held[0]!;
        const deploymentIds = [...new Set(held.flatMap((group) => (group.deploymentId === undefined ? [] : [group.deploymentId])))];
        const reached = (catalogue?.reach ?? []).filter((entry) => entry.deploymentIds.some((id) => deploymentIds.includes(id))).map((entry) => entry.id);
        const sum = (field: 'calls' | 'estimatedCalls' | 'inputTokens' | 'outputTokens' | 'cachedInputTokens' | 'cacheCreationInputTokens' | 'cacheCreationLongInputTokens' | 'reasoningOutputTokens') =>
          held.reduce((total, group) => total + group[field], 0);
        // Coverage can differ by route and by the hosted tools each call used.
        const prices = held.map((group) => priceNow(group, sources));
        const price = prices.find((found) => found !== undefined);
        const uncoveredCalls = held.reduce((total, group, index) => total + (prices[index] === undefined ? group.calls : 0), 0);
        return {
          provider: first.provider,
          model: first.model,
          models: [...new Set(reached)].sort(),
          deploymentIds,
          calls: sum('calls'),
          estimatedCalls: sum('estimatedCalls'),
          usage: {
            inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), cachedInputTokens: sum('cachedInputTokens'),
            cacheCreationInputTokens: sum('cacheCreationInputTokens'), cacheCreationLongInputTokens: sum('cacheCreationLongInputTokens'),
            reasoningOutputTokens: sum('reasoningOutputTokens'),
          },
          firstSeenAt: isoOrNull(Math.min(...held.map((group) => group.firstSettledAt))),
          lastSeenAt: isoOrNull(Math.max(...held.map((group) => group.lastSettledAt))),
          price: price === undefined ? null : { source: price.source, version: price.version, price: price.input, free: isFreeCard(price.card) },
          // Calls no price covers yet: what a price would still be needed for.
          uncoveredCalls,
        };
      }).sort((left, right) => right.calls - left.calls || (left.provider < right.provider ? -1 : left.provider > right.provider ? 1 : left.model < right.model ? -1 : 1));
      return send(c, { object: 'list', retentionDays: UNPRICED_SETTLEMENT_RETENTION_MS / 86_400_000, data });
    });

    /**
     * Prices one upstream model's unpriced calls at the price that covers it
     * now, as one audited change whose ledger write is its durable part. A
     * preview prices nothing.
     */
    async function reprice(principal: ControlPrincipal, provider: string, model: string, mode: 'preview' | 'apply' | 'afterOverride'): Promise<RepriceOutcome> {
      // Calls this replica settled a moment ago may still be queued: write them
      // first, waiting at most a couple of seconds, so they are found and priced.
      await settleQueued();
      const sources = repriceSources(options.catalogue());
      const run = () => repriceUnpriced({ store: spend, ledger, sources, provider, model, dryRun: mode === 'preview', onRepriced: fillTraceCosts });
      // Nothing to price is no change, and a model no price covers yet is refused before one is journaled.
      const groups = await spend.unpricedUsage({ provider, model });
      if (groups.every((group) => priceNow(group, sources) === undefined)) {
        const calls = groups.reduce((total, group) => total + group.calls, 0);
        // An override has already committed. Report what it left uncovered without rejecting the save.
        if (calls === 0 || mode === 'afterOverride') return { calls: 0, estimatedCalls: 0, costNanoUsd: 0, unpricedCalls: calls, workspaceIds: [] };
        throw invalid('model', `no price covers any of the ${calls} unpriced calls to ${provider} ${model}. Check the rates for tokens and any hosted tools used.`);
      }
      if (mode === 'preview') return run();
      let outcome: RepriceOutcome | undefined;
      await service.mutate(principal, {
        action: 'price_override.reprice',
        resource: { type: 'price_override', id: priceOverrideId(provider, model) },
        plan: () => undefined,
        persist: async () => {
          try {
            outcome = await run();
          } catch (error) {
            throw new AccessApiError('ledger_unavailable', `the spend ledger could not price these calls, so no more were priced: ${describeError(error)}`);
          }
        },
      }, mutateOptions());
      return outcome!;
    }

    const repricedView = (principal: ControlPrincipal, outcome: RepriceOutcome) => ({
      calls: outcome.calls,
      estimatedCalls: outcome.estimatedCalls,
      unpricedCalls: outcome.unpricedCalls,
      cost: moneyOf(outcome.costNanoUsd, view(principal, ORG_SCOPE)),
      workspaceIds: outcome.workspaceIds,
    });

    app.post('/pricing/unpriced/reprice', async (c) => {
      const principal = gateDecision(c).principal;
      const body = await jsonBody(c);
      onlyFields(body, ['provider', 'model', 'dryRun']);
      const { provider, model } = body;
      if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') throw invalid('provider', 'name the provider and upstream model whose calls to price');
      if (body['dryRun'] !== undefined && typeof body['dryRun'] !== 'boolean') throw invalid('dryRun', 'dryRun is true or false');
      const dryRun = body['dryRun'] === true;
      const outcome = await reprice(principal, provider, model, dryRun ? 'preview' : 'apply');
      return send(c, { object: 'unpriced_reprice', provider, model, dryRun, ...repricedView(principal, outcome) });
    });

    const setOverride = async (c: Context, key: { readonly provider: string; readonly model: string } | undefined, created: boolean): Promise<Response> => {
      const principal = gateDecision(c).principal;
      const body = await jsonBody(c);
      onlyFields(body, created ? ['provider', 'model', 'price', 'free', 'note', 'applyToUnpriced'] : ['price', 'free', 'note', 'applyToUnpriced']);
      if (body['applyToUnpriced'] !== undefined && typeof body['applyToUnpriced'] !== 'boolean') throw invalid('applyToUnpriced', 'applyToUnpriced is true or false');
      const target = key ?? { provider: body['provider'], model: body['model'] };
      if (typeof target.provider !== 'string' || typeof target.model !== 'string') throw invalid('provider', 'name the provider and upstream model the price is for');
      if (body['free'] !== undefined && body['free'] !== true) throw invalid('free', 'free is true, or absent');
      if ((body['free'] === true) === (body['price'] !== undefined)) throw invalid('price', 'give a price, or mark the model free, not both');
      const price: PriceCardInput = body['free'] === true ? FREE_PRICE : (body['price'] as PriceCardInput);
      const id = priceOverrideId(target.provider, target.model);
      const existed = service.model().entities.has(`${LIMITS_NAMESPACE}/${PRICE_OVERRIDE_KIND}/${id}`);
      const override = await service.mutate(principal, {
        action: 'price_override.set',
        resource: { type: 'price_override', id },
        changedFields: ['price'],
        plan: (tx) => tx.pricing.setPriceOverride({ provider: target.provider as string, model: target.model as string, price, ...(body['note'] === undefined ? {} : { note: parseNote(body['note']) }) }),
      }, mutateOptions());
      // The calls this model served with no price, priced now at the price it has from here on.
      const repriced = body['applyToUnpriced'] === true ? repricedView(principal, await reprice(principal, target.provider as string, target.model as string, 'afterOverride')) : undefined;
      return send(c, { ...overrideView(override), ...(repriced === undefined ? {} : { repriced }) }, existed ? 200 : 201);
    };

    app.post('/pricing/overrides', (c) => setOverride(c, undefined, true));

    app.patch('/pricing/overrides/:overrideId', (c) => {
      const key = parsePriceOverrideId(c.req.param('overrideId'));
      if (key === undefined) throw new AccessApiError('not_found', 'not found');
      return setOverride(c, key, false);
    });

    app.delete('/pricing/overrides/:overrideId', async (c) => {
      const principal = gateDecision(c).principal;
      const key = parsePriceOverrideId(c.req.param('overrideId'));
      if (key === undefined) throw new AccessApiError('not_found', 'not found');
      const id = priceOverrideId(key.provider, key.model);
      await service.mutate(principal, {
        action: 'price_override.delete',
        resource: { type: 'price_override', id },
        changedFields: ['price'],
        plan: (tx) => tx.pricing.removePriceOverride(key.provider, key.model),
      }, mutateOptions());
      return send(c, { object: 'price_override', id, deleted: true });
    });

    // ── Spend ────────────────────────────────────────────────────────────────

    app.get('/spend/subject', (c) => {
      const principal = gateDecision(c).principal;
      const target = spendTarget(new URL(c.req.url).searchParams);
      if (target.kind !== 'scope') throw invalid('requestId', 'a subject is a key, user, workspace or the org, not a request');
      const scope = target.scope;
      const model = service.model();
      const now = clock();
      const snapshotKey = scope.kind === 'key' ? model.snapshot.keys.get(scope.id) : undefined;
      // A key binds its whole chain; a user, container or the org, the budgets set on it.
      const bound = snapshotKey !== undefined
        ? limits.gate.evaluate({ limitSubject: snapshotKey.limitSubject })
        : model.limitsRecords.budgets
            // Match the key's gate: alert thresholds remain listed budgets, not binding caps.
            .filter((budget) => budget.onLimit === 'refuse' && sameScope(targetScope(budget.target), scope))
            .map((budget) => evaluateBudget(applicableOn(budget, scope), ledger, now));
      // A budget above the reader's `budgets.read` (the org's, to a reader of
      // one key) is left out, and the effective one is the tightest of the rest.
      const budgetsVisible = readFilter(c, 'budgets.read');
      const evaluated = bound.filter((budget) => {
        const definition = isEntityId('bud', budget.budgetId) ? budgetById(budget.budgetId, model) : undefined;
        // A playground key's fixed budget is no entity: it is the key's own,
        // though it reads its creator's pool, which no key record names.
        if (budget.budgetId === PLAYGROUND_BUDGET_ID) return budgetsVisible(scopeResource(scope, model));
        return budgetsVisible(definition === undefined ? scopeResource(budget.scope, model) : readResource(definition, principal, model));
      });
      let constraining: (typeof evaluated)[number] | undefined;
      for (const budget of evaluated) if (constraining === undefined || budget.remainingNanoUsd < constraining.remainingNanoUsd) constraining = budget;
      const rows = evaluated.map((budget) => {
        const moneyView = view(principal, budget.scope);
        return {
          budgetId: budget.budgetId,
          scope: budget.scope,
          window: budget.window,
          appliesVia: budget.appliesVia,
          limit: moneyOf(budget.limitNanoUsd, moneyView),
          spent: moneyOf(budget.spentNanoUsd, moneyView),
          remaining: moneyOf(budget.remainingNanoUsd, moneyView),
          resetsAt: isoOrNull(budget.resetsAt),
          exceeded: budget.exhausted,
          constraining: budget === constraining,
        };
      });
      const ownView = view(principal, scope);
      const windows = Object.fromEntries(BUDGET_WINDOWS.map((window) => [window, moneyOf(ledger.spent(scope, window, now), ownView)]));
      const effective = constraining === undefined ? null : {
        scope: constraining.scope,
        window: constraining.window,
        remaining: moneyOf(constraining.remainingNanoUsd, view(principal, constraining.scope)),
        resetsAt: isoOrNull(constraining.resetsAt),
      };
      return send(c, {
        object: 'subject_limits',
        subject: snapshotKey === undefined ? { [`${scope.kind}Id`]: scope.id } : snapshotKey.limitSubject,
        effective,
        budgets: rows,
        rateLimits: (snapshotKey?.rateLimits ?? []).map((rule) => ({ scope: rule.scope, perMinute: rule.perMinute, burst: rule.burst ?? rule.perMinute, enforcement: limits.rateScope })),
        spend: windows,
        ledger: ledgerState(),
      });
    });

    app.get('/spend/series', async (c) => {
      const principal = gateDecision(c).principal;
      const query = new URL(c.req.url).searchParams;
      const target = spendTarget(query);
      if (target.kind !== 'scope') throw invalid('requestId', 'a series is of a scope, not of a request');
      const { kind: scopeKind, id: scopeId } = target.scope;
      const window = query.get('window') ?? 'day';
      if (window !== 'day' && window !== 'week' && window !== 'month') throw invalid('window', 'window is day, week or month');
      const now = clock();
      const to = query.get('to') === null ? now : Date.parse(query.get('to')!);
      const from = query.get('from') === null ? to - 30 * 86_400_000 : Date.parse(query.get('from')!);
      if (!Number.isFinite(from) || !Number.isFinite(to) || from > to || from < 0) throw invalid('from', 'from and to are ISO times, from before to');
      const starts: number[] = [];
      for (let start = spendWindowStart(window, from); start <= to; start = windowEndMs(window, start)!) {
        starts.push(start);
        if (starts.length > MAX_SERIES_POINTS) throw invalid('from', `a series holds at most ${MAX_SERIES_POINTS} points`);
      }
      const counters = await spend.counters({ scopeKind, window, from: starts[0]!, to: starts[starts.length - 1]!, scopeIds: [scopeId] });
      const byStart = new Map(counters.map((counter) => [counter.windowStart, counter]));
      const moneyView = view(principal, { kind: scopeKind, id: scopeId });
      return send(c, {
        object: 'series',
        scope: { kind: scopeKind, id: scopeId },
        window,
        points: starts.map((start) => {
          const counter = byStart.get(start);
          return {
            windowStart: isoOrNull(start),
            spent: moneyOf(counter?.spentNanoUsd ?? 0, moneyView),
            calls: counter?.calls ?? 0,
            unpricedCalls: counter?.unpricedCalls ?? 0,
            estimatedCalls: counter?.estimatedCalls ?? 0,
            inputTokens: counter?.inputTokens ?? 0,
            outputTokens: counter?.outputTokens ?? 0,
          };
        }),
      });
    });

    app.get('/spend/settlements', async (c) => {
      const principal = gateDecision(c).principal;
      const query = new URL(c.req.url).searchParams;
      // One scope, or one request (install-wide readers only, as the gate judged it).
      const target = spendTarget(query);
      const limit = Math.min(MAX_SETTLEMENTS, Math.max(1, Number(query.get('limit') ?? 50) || 50));
      const since = query.get('since') === null ? undefined : Date.parse(query.get('since')!);
      if (since !== undefined && !Number.isFinite(since)) throw invalid('since', 'since is an ISO time');
      const entries: readonly SpendSettlement[] = await spend.settlements({
        ...(target.kind === 'request' ? { requestId: target.requestId } : { scope: target.scope }),
        ...(since === undefined ? {} : { since }),
        limit,
      });
      const moneyView = view(principal, target.kind === 'scope' ? target.scope : ORG_SCOPE);
      return send(c, {
        object: 'list',
        data: entries.map((entry) => ({
          id: entry.settlementId,
          kind: entry.kind,
          requestId: entry.requestId ?? null,
          admittedAt: isoOrNull(entry.admittedAt),
          settledAt: isoOrNull(entry.settledAt),
          cost: moneyOf(entry.costNanoUsd, moneyView),
          pricing: entry.pricing,
          provider: entry.provider ?? null,
          model: entry.model ?? null,
          deploymentId: entry.deploymentId ?? null,
          priceSource: entry.priceSource ?? null,
          priceVersion: entry.priceVersion ?? null,
          usage: entry.usage ?? null,
        })),
      });
    });
  }

  function ledgerState() {
    const health = ledger.health();
    return { mode: health.mode, state: health.state, pending: health.pending, lastSyncAt: isoOrNull(health.lastSyncAt), rateLimits: limits.rateScope };
  }

  function deploymentPrices(): (deploymentId: string) => DeploymentPrice | undefined {
    const catalogue = options.catalogue();
    const pricer = limits.gate.pricerFor(limits.gate.priceSnapshot({ deploymentPrices: catalogue?.deploymentPrices, catalogue: catalogue?.prices }));
    const facts = { at: clock() };
    const deployments = new Map((catalogue?.deployments ?? []).map((deployment) => [deployment.deploymentId, deployment]));
    return (deploymentId) => {
      const deployment = deployments.get(deploymentId);
      if (deployment === undefined) return undefined;
      const best = pricesFor({ provider: deployment.provider, providerApiId: deployment.providerApiId, model: deployment.model, deploymentId }, pricer, facts)[0];
      const rates = best?.input;
      return {
        provider: deployment.provider,
        model: deployment.model,
        price: rates === undefined ? null : {
          input: rates.input,
          output: rates.output,
          ...(rates.cachedInput === undefined ? {} : { cachedInput: rates.cachedInput }),
          ...(rates.cacheWrite === undefined ? {} : { cacheWrite: rates.cacheWrite }),
        },
        free: best === undefined ? false : isFreeCard(best.card),
      };
    };
  }

  return {
    register,
    resources,
    spendReader,
    deploymentPrices,
  };
}
