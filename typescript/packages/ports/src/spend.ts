// The spend ledger port.
//
// Interfaces and error classes. Window arithmetic, what a settlement adds and
// the amount checks every backend shares are in spend-support.ts, the
// reference in in-memory-spend-store.ts, and the suite the embedded SQLite
// ledger and the Postgres adapter pass in conformance/spend.ts.
//
// Counters are facts: every settlement is added to every scope of its chain in
// every window, whether or not a budget watches that scope, so creating,
// deleting or re-creating a budget never resets spend. Money is integer
// nano-USD. Settlement is idempotent per attempt id, so a retried flush or a
// crash replay can never double-charge.
//
// A counter is a JS number, exact to 2^53 - 1: about $9.0M of nano-USD. The
// org `total` counter of a large install can reach that, and every settlement
// lands in it, so a counter saturates at the limit instead of refusing the
// batch: refusing would stop the ledger for every scope, and with it every
// budgeted subject. A saturated amount means "at least this much", so a budget
// gate treats a counter at the limit as exhausted: a `total` budget counting
// from a baseline could otherwise stall short of its own limit.

/**
 * `member` is one person's spend in one workspace: its id is
 * `<workspace id>:<user id>`, charged for a key the person holds there.
 * `model` is the spend on one public model, in one workspace or across the
 * organisation: its id is `<workspace id>:<public model id>`, or
 * `org_default:<public model id>`, charged for every request naming it.
 */
export type SpendScopeKind = 'key' | 'member' | 'user' | 'workspace' | 'org' | 'model';

/**
 * Ids are public (`/^[A-Za-z0-9._:-]{1,128}$/`); the org scope is
 * `org_default`. A `model` scope's id is checked apart (`isSpendModelScopeId`):
 * the public model id it ends with is whatever text a client may send as `model`.
 */
export interface SpendScope {
  readonly kind: SpendScopeKind;
  readonly id: string;
}

/** UTC calendar windows; `total` starts at 0. */
export type SpendWindow = 'day' | 'week' | 'month' | 'total';

export interface SpendCounterKey {
  readonly scope: SpendScope;
  readonly window: SpendWindow;
  /** Epoch ms of the window start. */
  readonly windowStart: number;
}

export interface SpendTokenSums {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationInputTokens: number;
  readonly reasoningOutputTokens: number;
}

/**
 * The most any counter amount reaches, and minus it the least: an amount that
 * would pass it holds there while the rest of the settlement applies.
 */
export const SPEND_COUNTER_LIMIT = Number.MAX_SAFE_INTEGER;

/** Amounts saturate at `±SPEND_COUNTER_LIMIT`. */
export interface SpendCounter extends SpendCounterKey, SpendTokenSums {
  readonly spentNanoUsd: number;
  readonly calls: number;
  readonly unpricedCalls: number;
  readonly estimatedCalls: number;
  /** Store clock, epoch ms. */
  readonly updatedAt: number;
}

/**
 * Per-model daily counters: the spend report's lines by model, without a
 * scan of settlements. `provider`/`model` are the priced deployment's upstream
 * identity.
 */
export interface SpendModelCounterKey {
  readonly scope: SpendScope;
  /** Epoch ms of the UTC day. */
  readonly day: number;
  readonly provider: string;
  readonly model: string;
}

/** Amounts saturate at `±SPEND_COUNTER_LIMIT`. */
export interface SpendModelCounter extends SpendModelCounterKey, SpendTokenSums {
  readonly spentNanoUsd: number;
  readonly calls: number;
  readonly updatedAt: number;
}

export type SettlementPricing = 'provider_reported' | 'priced' | 'estimated' | 'unpriced' | 'none';

/**
 * What an unpriced attempt is priced from once it has a price, beyond its
 * token sums: whether those sums are the meter's estimate, and the parts of a
 * usage report a price card charges apart. Kept only on an unpriced attempt.
 */
export interface SpendUsageDetail {
  /** The usage is the meter's estimate, not a provider's report: priced later, the call is `estimated`. */
  readonly estimated?: true;
  /** A complete TTL breakdown of `cacheCreationInputTokens`, longest TTLs priced at their own rate. */
  readonly cacheCreationByTtl?: readonly { readonly ttlSeconds: number; readonly tokens: number }[];
  /** Calls to each hosted tool, billed per call beside the tokens. */
  readonly toolCalls?: Readonly<Record<string, number>>;
  /**
   * The ProviderApi the call was priced on, which a catalogue price names: a
   * model the provider billed in place of the dispatched one has no
   * deployment of its own to read it from.
   */
  readonly providerApiId?: string;
}

/** Nonsecret provider credential attribution, independent of the caller's billing scopes. */
export interface SpendProviderKey {
  readonly id: string;
  readonly slot: string;
  readonly origin: 'workspace' | 'global' | 'environment';
}

export interface SpendSettlement {
  /** `<requestId>:<attempt>` for an attempt, `adj:<ulid>` for an adjustment. Never client-derived. */
  readonly settlementId: string;
  readonly kind: 'attempt' | 'adjustment';
  /** The window a settlement lands in is the one checked at admission. */
  readonly admittedAt: number;
  readonly settledAt: number;
  /** The chain charged, narrowest first. */
  readonly scopes: readonly SpendScope[];
  /** Default: every window. An adjustment names exactly one. */
  readonly windows?: readonly SpendWindow[];
  /** At least 0 for an attempt; signed for an adjustment. A safe integer. */
  readonly costNanoUsd: number;
  readonly pricing: SettlementPricing;
  readonly requestId?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly deploymentId?: string;
  readonly providerKey?: SpendProviderKey;
  readonly priceSource?: string;
  readonly priceVersion?: string;
  readonly usage?: Partial<SpendTokenSums>;
  /** Only on an unpriced attempt: see `SpendUsageDetail`. */
  readonly usageDetail?: SpendUsageDetail;
  readonly reasonCode?: 'correction' | 'grant' | 'refund';
  /** Store clock, epoch ms: when an attempt recorded as unpriced was priced (`SpendStore.reprice`). */
  readonly repricedAt?: number;
}

/** A price for one attempt the store holds as unpriced: what `SpendStore.reprice` charges it. */
export interface SpendReprice {
  readonly settlementId: string;
  /** At least 0. */
  readonly costNanoUsd: number;
  /** `estimated` when the attempt's usage was an estimate. */
  readonly pricing: 'priced' | 'estimated';
  readonly priceSource: string;
  readonly priceVersion: string;
}

export interface SpendRepriceResult {
  /** The attempts this call priced, as the store now holds them; one it no longer held as unpriced is absent. */
  readonly repriced: readonly SpendSettlement[];
  /** Post-values of every counter a repriced attempt moved that the store still holds. */
  readonly counters: readonly SpendCounter[];
}

/** Unpriced attempts that name their upstream provider and model, settled at or after `since`. */
export interface SpendUnpricedQuery {
  readonly since?: number;
  readonly provider?: string;
  readonly model?: string;
}

/** Unpriced attempts on the same route that need the same rates to be priced. */
export interface SpendUnpricedGroup extends SpendTokenSums {
  readonly provider: string;
  readonly model: string;
  readonly deploymentId?: string;
  /** `SpendUsageDetail.providerApiId`. */
  readonly providerApiId?: string;
  /** An attempt without recorded usage cannot be priced. */
  readonly hasUsage: boolean;
  /** Hosted tools with positive call counts, sorted by id. */
  readonly tools: readonly string[];
  readonly calls: number;
  /** Those whose usage is the meter's estimate. */
  readonly estimatedCalls: number;
  /** The cache creation input tokens recorded at one hour or longer in complete per-call TTL breakdowns. */
  readonly cacheCreationLongInputTokens: number;
  readonly firstSettledAt: number;
  readonly lastSettledAt: number;
}

export interface SpendUnpricedSettlementsQuery {
  readonly provider: string;
  readonly model: string;
  /** Exclusive: the last settlement id of the previous page. */
  readonly after?: string;
  readonly limit: number;
}

export interface SpendPruneCutoffs {
  readonly settlementsBefore: number;
  /**
   * An unpriced attempt is kept until this instant instead, so it can still
   * be priced once its model has a price. At most `settlementsBefore`.
   */
  readonly unpricedSettlementsBefore: number;
  readonly dayCountersBefore: number;
}

export interface SpendApplyOptions {
  /**
   * The least any counter the call's newly applied settlements move may end
   * at: a call that would take one below it is refused whole
   * (`SpendFloorError`), settlement rows included. The store reads each
   * counter under the lock its write takes, so two credits sent to two
   * replicas at once are judged one after the other, never both on what
   * each read. A counter with no row holds 0, and one another writer creates
   * while the call is judged is judged on what that writer wrote. Never
   * below 0, so a credit to a counter nobody has written is always refused.
   */
  readonly floorNanoUsd?: number;
}

export interface SpendApplyResult {
  /** Settlement ids newly applied; a replayed id is absent. */
  readonly applied: readonly string[];
  /** Post-values of every counter a newly applied settlement touched. */
  readonly counters: readonly SpendCounter[];
}

export interface SpendCounterQuery {
  readonly scopes?: readonly SpendScope[];
  readonly scopeKind?: SpendScopeKind;
  readonly window: SpendWindow;
  /** Both bounds inclusive. */
  readonly windowStartFrom: number;
  readonly windowStartTo: number;
  readonly orderBy?: 'spent_desc';
  readonly limit?: number;
  readonly cursor?: string;
}

/**
 * One read for a whole report (every member's days of a month), instead of a
 * series call per scope. Unset `scopeIds` means every scope of the kind.
 */
export interface SpendCountersRequest {
  readonly scopeKind: SpendScopeKind;
  readonly window: SpendWindow;
  /** Window starts, both inclusive. */
  readonly from: number;
  readonly to: number;
  readonly scopeIds?: readonly string[];
}

export interface SpendModelCountersRequest {
  readonly scopeKind: SpendScopeKind;
  /** Both inclusive. */
  readonly fromDay: number;
  readonly toDay: number;
  readonly scopeIds?: readonly string[];
}

export interface SpendStore {
  readonly location: string;
  /**
   * Atomic, and idempotent per settlement id: an id the store already holds
   * applies nothing, so it is never refused for a floor either.
   */
  apply(entries: readonly SpendSettlement[], options?: SpendApplyOptions): Promise<SpendApplyResult>;
  /**
   * Counters of the followed windows updated at or after the cursor, for
   * replicas' local views. The returned cursor is the store clock at the read;
   * a caller passes it back less a margin, because a write stamped just
   * before the read can commit just after it.
   */
  changedSince(
    cursor: number | undefined,
    windows: readonly Pick<SpendCounterKey, 'window' | 'windowStart'>[],
  ): Promise<{ readonly counters: readonly SpendCounter[]; readonly cursor: number }>;
  query(query: SpendCounterQuery): Promise<{ readonly counters: readonly SpendCounter[]; readonly nextCursor?: string }>;
  counters(request: SpendCountersRequest): Promise<readonly SpendCounter[]>;
  modelCounters(request: SpendModelCountersRequest): Promise<readonly SpendModelCounter[]>;
  settlements(filter: {
    readonly requestId?: string;
    readonly scope?: SpendScope;
    readonly since?: number;
    readonly limit: number;
  }): Promise<readonly SpendSettlement[]>;
  /**
   * Attempts held as unpriced that name their upstream provider and model,
   * summed by provider, model, deployment, ProviderApi, usage presence and
   * hosted tools used, in that order.
   */
  unpricedUsage(query: SpendUnpricedQuery): Promise<readonly SpendUnpricedGroup[]>;
  /** One upstream model's unpriced attempts, by settlement id. */
  unpricedSettlements(query: SpendUnpricedSettlementsQuery): Promise<readonly SpendSettlement[]>;
  /**
   * Atomic. Prices each named attempt the store still holds as unpriced:
   * records its cost, pricing, price and `repricedAt`, and adds the cost to
   * every counter it was counted in, at its admission, moving it from the
   * unpriced calls (to the estimated ones when it is `estimated`). An id the
   * store does not hold as an unpriced attempt is skipped, so a retry or a
   * second price never charges a call twice. A day counter already pruned
   * stays pruned.
   */
  reprice(entries: readonly SpendReprice[]): Promise<SpendRepriceResult>;
  /** Week, month and total counters are kept; only settlements and old day counters go. */
  prune(cutoffs: SpendPruneCutoffs): Promise<void>;
  close(): Promise<void>;
}

/** A settlement's cost or token count that is not a safe integer, or a negative attempt cost. Nothing was applied. */
export class SpendAmountError extends RangeError {
  readonly settlementId: string;
  constructor(settlementId: string, message: string) {
    super(`settlement ${settlementId}: ${message}`);
    this.name = 'SpendAmountError';
    this.settlementId = settlementId;
  }
}

/** A counter the call would have taken below its floor (`SpendApplyOptions`). Nothing was applied. */
export class SpendFloorError extends Error {
  readonly counter: SpendCounterKey;
  /** What the store held in the counter, read under its lock. */
  readonly spentNanoUsd: number;
  readonly floorNanoUsd: number;
  constructor(counter: SpendCounterKey, spentNanoUsd: number, floorNanoUsd: number) {
    super(`the ${counter.scope.kind} ${counter.scope.id} ${counter.window} counter holds ${spentNanoUsd} nano-USD and may not go below ${floorNanoUsd}`);
    this.name = 'SpendFloorError';
    this.counter = { scope: { kind: counter.scope.kind, id: counter.scope.id }, window: counter.window, windowStart: counter.windowStart };
    this.spentNanoUsd = spentNanoUsd;
    this.floorNanoUsd = floorNanoUsd;
  }
}

/** The backend could not be reached; the ledger fails closed only for budgeted subjects. */
export class SpendStoreUnavailableError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message);
    this.name = 'SpendStoreUnavailableError';
    if (options?.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }
}
