import type { ContinuationLookupKey, ContinuationToolCallReplay, ProviderContinuationTarget } from '../ir/continuation-types.js';
import type { OpenContinuation } from '../ir/continuation.js';
import type { TokedexRouter } from '../router.js';
import type { ResponseContinuationOptions } from './options.js';
import { FidelityError } from '../ir/errors.js';
import { continuationIssue } from './continuation-resolution.js';
import { continuationKeyId } from '../internal/continuation-key.js';

const DEFAULT_CONTINUATION_LEASE_TTL_MS = 5 * 60_000;

/** Writes one attempt's continuation lease, adding to it as the response produces keys. */
export class ContinuationLeaseWriter {
  private readonly keys = new Map<string, ContinuationLookupKey>();
  private readonly replayItems = new Map<string, ContinuationToolCallReplay>();
  private readonly leaseId: string;
  private readonly createdAt: number;
  private reason: OpenContinuation["reason"] | undefined;

  constructor(
    private readonly router: TokedexRouter,
    private readonly context: ResponseContinuationOptions | undefined,
    private readonly target: ProviderContinuationTarget,
  ) {
    this.leaseId = `lease_${(context?.randomUuid ?? (() => crypto.randomUUID()))()}`;
    this.createdAt = (context?.now ?? Date.now)();
  }

  /** Stores the lease with this continuation's keys added. False when there is nothing to store, or one route and no store. */
  async add(open: OpenContinuation | undefined, path: string): Promise<boolean> {
    if (open === undefined) return false;
    if (this.context === undefined) {
      if (this.router.routes.length === 1) return false;
      throw new FidelityError([
        continuationIssue(
          "router.continuation.affinity_unavailable",
          path,
          "the continuation lease could not be committed before response output",
          undefined,
          this.target.providerProfileId,
        ),
      ]);
    }
    for (const key of open.keys) this.keys.set(continuationKeyId(key), key);
    for (const replay of open.replayItems ?? [])
      this.replayItems.set(replay.callId, replay);
    if (this.reason === undefined || open.reason === "client_tool_calls")
      this.reason = open.reason;
    const ttl = this.context.leaseTtlMs ?? DEFAULT_CONTINUATION_LEASE_TTL_MS;
    if (!Number.isFinite(ttl) || ttl <= 0)
      throw new TypeError(
        "continuation leaseTtlMs must be positive and finite",
      );
    await this.context.store.put({
      schemaVersion: 1,
      leaseId: this.leaseId,
      ownerKey: this.context.ownerKey,
      publicModelGroup: this.context.publicModelGroup,
      target: this.target,
      reason: this.reason ?? open.reason,
      keys: [...this.keys.values()],
      ...(this.replayItems.size === 0
        ? {}
        : { replayItems: [...this.replayItems.values()] }),
      createdAt: this.createdAt,
      expiresAt: this.createdAt + ttl,
    });
    return true;
  }
}
