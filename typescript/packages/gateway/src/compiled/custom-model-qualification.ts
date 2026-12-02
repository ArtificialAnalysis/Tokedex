import { randomUUID } from 'node:crypto';
import type { EnvSource } from '@tokedex/engine';
import { AccessApiError, type ControlPrincipal } from '../access/contract/index.js';
import { assertQualificationPrincipal, qualificationCapNanoUsd, withQualificationInferenceKey } from '../access/qualification-key.js';
import type { AccessRuntime } from '../access/runtime.js';
import type { QualificationClaim, StoreState } from '../config/store-state.js';
import { generateKeyId } from '../auth/key-id.js';
import { costCall } from '../pricing/price-usage.js';
import { customModelMemberIndex, type AdminCustomModelManager } from './admin-custom-models.js';
import type { createCompiledGatewayApp } from './app.js';
import { narrowOperatorDeclaration, operatorQualificationProtocol, publicModelIdKey } from './operator/declarations.js';
import { OperatorCredentialError } from './operator/credentials.js';
import type { QualificationPoolCredential } from './operator/endpoint-key-pools.js';
import { confirmQualificationAccounting, readSharedQualificationAccounting } from './operator/qualification-accounting.js';
import { operatorQualificationRunMatches, type OperatorQualification, type QualificationCheck } from './operator/qualification-state.js';
import { NativeQualificationFailure, qualificationInputBounds, runNativeQualification } from './operator/qualification-suite.js';
import type { CompiledFailureMetadata } from './errors.js';
import { GatewayError } from '@tokedex/engine';

export interface CustomQualificationPorts {
  readonly access: Pick<AccessRuntime, 'service' | 'spend' | 'limits'>;
  readonly log?: (entry: QualificationLogEntry) => void;
  /** Supplied only by the coherent Postgres composition root, not mode inference. */
  readonly shared?: { readState(): Promise<StoreState> };
  /** Composes normal guarded inference, never a direct provider probe or live publication. */
  createCandidate(state: StoreState, claim: { readonly publicModelId: string; readonly provider?: string; readonly runId: string; readonly revision: string; readonly credential?: QualificationPoolCredential; readonly onFailure: (metadata: CompiledFailureMetadata) => void }): Promise<ReturnType<typeof createCompiledGatewayApp>>;
}

export interface QualificationLogEntry {
  readonly event: 'qualification_start' | 'qualification_check' | 'qualification_end';
  readonly runId: string;
  readonly check?: QualificationCheck;
  readonly gatewayStatus?: number;
  readonly upstreamStatus?: number;
  readonly requestId?: string;
  readonly latencyMs?: number;
  readonly result: 'testing' | 'passed' | 'failed' | 'unknown';
  readonly reason?: OperatorQualification['failure'];
}

/** Only typed upstream HTTP facts identify upstream failures; local statuses do not. */
export function qualificationFailureReason(error: unknown, signal: AbortSignal, metadata?: CompiledFailureMetadata): NonNullable<OperatorQualification['failure']> {
  if (signal.aborted) return signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError' ? 'timeout' : 'cancelled';
  if (metadata?.capExceeded === true) return 'cap_exceeded';
  if (metadata?.timeout === true) return 'timeout';
  const status = metadata?.upstreamStatus;
  if (status === 401 || status === 403) return 'upstream_auth';
  if (status === 404) return 'upstream_not_found';
  if (status === 429) return 'upstream_rate_limited';
  if (status !== undefined && status >= 500 && status <= 599) return 'upstream_error';
  if (metadata?.invalidResponse === true) return 'protocol_mismatch';
  return error instanceof NativeQualificationFailure ? error.failure : 'incompatible';
}

export interface QualificationRunRequest {
  readonly publicModelId: string;
  readonly provider?: string;
  readonly revision: string;
  /** Compare-and-swap the last run as well as the semantic revision: a replay earns no new calls. */
  readonly previousRunId?: string;
  readonly workspaceId: string;
  readonly capUsd: unknown;
  readonly consent: true;
  readonly principal: ControlPrincipal;
  readonly sessionIdleDeadline: number;
  readonly stillAuthorized: () => Promise<boolean>;
  /** A durable testing claim was published; transport failure never cancels it. */
  readonly accepted?: (runId: string) => void;
}

/** Private candidates are never mounted; shared exclusivity belongs to durable claims. */
export function createCustomModelQualification(options: CustomQualificationPorts & {
  readonly manager: AdminCustomModelManager;
  readonly env: EnvSource;
  readonly state: () => StoreState;
  /** Normal audited, serialized prepare/persist/activate, with a fresh authorization check inside the serialiser. */
  readonly publish: (mutate: (state: StoreState) => StoreState, authorize: () => Promise<void>, principal: ControlPrincipal, publicationId?: string) => Promise<void>;
}) {
  const active = new Map<string, { readonly runId: string; readonly provider: string | undefined; readonly abort: AbortController; readonly done: Promise<void>; committing: boolean }>();
  let closing = false;
  const declaration = (state: StoreState, id: string, provider?: string) => {
    const entries = state.adminConfiguration?.customModels ?? [];
    const value = entries[customModelMemberIndex(entries, id, provider)];
    const parsed = narrowOperatorDeclaration(value);
    if (typeof parsed === 'string') throw new AccessApiError('validation_failed', 'custom model declaration is absent or invalid');
    return parsed;
  };

  return {
    async start(input: QualificationRunRequest): Promise<void> {
      assertQualificationPrincipal(input.principal, Date.now());
      const capNanoUsd = qualificationCapNanoUsd(input.capUsd);
      if (input.consent !== true) throw new AccessApiError('validation_failed', 'explicit approval is required for each qualification run');
      const activeKey = options.shared === undefined ? input.publicModelId : publicModelIdKey(input.publicModelId);
      if (closing || (options.shared === undefined ? active.size > 0 : active.has(activeKey))) throw new AccessApiError('validation_failed', 'another qualification is running; no additional calls were approved');
      const preflight = options.shared === undefined ? options.state() : await options.shared.readState();
      const target = declaration(preflight, input.publicModelId, input.provider);
      const provider = target.provider;
      const member = provider === undefined ? {} : { provider };
      try { options.manager.assertProviderCredential(preflight, target, input.workspaceId); }
      catch (error) {
        if (error instanceof OperatorCredentialError) throw new AccessApiError('validation_failed', error.message);
        throw error;
      }
      const runId = randomUUID();
      const ownerNonce = randomUUID();
      const deadline = Math.min(Date.now() + 5 * 60_000, input.sessionIdleDeadline);
      const keyId = generateKeyId(Date.now());
      const abort = new AbortController();
      // The accepted run belongs to the gateway, not its HTTP response transport.
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5 * 60_000)]);
      const startedAt = Date.now();
      const log = (entry: Omit<QualificationLogEntry, 'runId'>) => {
        try { (options.log ?? ((value) => console.info(JSON.stringify(value))))({ ...entry, runId }); } catch { /* best effort */ }
      };
      let result: QualificationLogEntry['result'] = 'unknown';
      let reason: OperatorQualification['failure'];
      let failedCheck: QualificationCheck | undefined;
      let metadata: CompiledFailureMetadata | undefined;
      let responseMetadata: Pick<CompiledFailureMetadata, 'gatewayStatus' | 'requestId'> | undefined;
      const failureMetadata = (): CompiledFailureMetadata | undefined => metadata;
      const httpMetadata = (): Pick<CompiledFailureMetadata, 'gatewayStatus' | 'requestId'> | undefined => responseMetadata;
      log({ event: 'qualification_start', result: 'testing' });
      let settled!: () => void;
      const done = new Promise<void>((resolve) => { settled = resolve; });
      const run = { runId, provider, abort, done, committing: false };
      active.set(activeKey, run);
      let claimed = false;
      let candidate: Awaited<ReturnType<CustomQualificationPorts['createCandidate']>> | undefined;
      let binding = '';
      let credential: QualificationPoolCredential | undefined;
      let claim: QualificationClaim | undefined;
      let publicationUncertain = false;
      let keyResponseKnown = false;
      let keyCreationStarted = false;
      let dispatched = 0;
      let sharedAccounting: (() => Promise<number>) | undefined;
      const authorizeSession = async () => {
        assertQualificationPrincipal(input.principal, Date.now());
        if (Date.now() >= input.sessionIdleDeadline || !await input.stillAuthorized()) throw new AccessApiError('permission_denied', 'the qualification session is no longer authorized');
      };
      const authorize = async () => {
        signal.throwIfAborted();
        await authorizeSession();
        signal.throwIfAborted();
      };
      const checkCurrent = (state: StoreState, requireLiveDeadline = true) => {
        const model = declaration(state, input.publicModelId, provider);
        if (!operatorQualificationRunMatches(model, options.manager.credentialBinding(state, model, options.env), { runId, revision: input.revision })) throw new NativeQualificationFailure('stale');
        if (credential !== undefined) {
          try {
            if (options.manager.qualificationCredential(state, model, input.workspaceId, credential) === undefined) throw new NativeQualificationFailure('stale');
          } catch (error) {
            if (error instanceof OperatorCredentialError) throw new NativeQualificationFailure('stale');
            throw error;
          }
        }
        if (options.shared !== undefined) {
          const own = state.qualificationClaims?.find((entry) => publicModelIdKey(entry.publicModelId) === activeKey);
          if (own?.runId !== runId || own.ownerNonce !== ownerNonce || own.keyId !== keyId || own.deadline !== deadline
            || own.revision !== input.revision || own.credentialBinding !== binding || own.publicModelId !== input.publicModelId
            || own.provider !== provider || (requireLiveDeadline && Date.now() >= deadline)) throw new NativeQualificationFailure();
        }
      };
      const current = async () => checkCurrent(options.shared === undefined ? options.state() : await options.shared.readState());
      let publicationRefusal: GatewayError | undefined;
      const publish: typeof options.publish = async (mutate, authorize, principal) => {
        try { await options.publish(mutate, authorize, principal, options.shared === undefined ? undefined : randomUUID()); }
        catch (error) {
          if (options.shared !== undefined) publicationUncertain = true;
          if (error instanceof GatewayError && error.kind === 'ServiceUnavailable') publicationRefusal = error;
          throw error;
        }
      };
      try {
        await publish((state) => {
          if (options.shared !== undefined && state.qualificationClaims?.some((entry) => publicModelIdKey(entry.publicModelId) === activeKey)) {
            throw new AccessApiError('validation_failed', 'an unresolved qualification claim blocks this model: its owner may be live, interrupted or unknown; an operator must clear it before another run');
          }
          const model = declaration(state, input.publicModelId, provider);
          if (model.qualification?.runId !== input.previousRunId) throw new AccessApiError('validation_failed', 'qualification status changed; reload and explicitly approve a new run');
          options.manager.assertProviderCredential(state, model, input.workspaceId);
          credential = options.manager.qualificationCredential(state, model, input.workspaceId);
          binding = options.manager.credentialBinding(state, model, options.env);
          const next = options.manager.startQualification(state, input.publicModelId, { runId, revision: input.revision, credentialBinding: binding, capNanoUsd }, provider);
          if (options.shared === undefined) return next;
          claim = { publicModelId: input.publicModelId, ...member, runId, ownerNonce, revision: input.revision, credentialBinding: binding, deadline, keyId };
          return { ...next, qualificationClaims: [...(state.qualificationClaims ?? []), claim] };
        }, authorize, input.principal);
        claimed = true;
        input.accepted?.(runId);
        await authorize();
        await current();
        const model = declaration(options.state(), input.publicModelId, provider);
        const protocol = operatorQualificationProtocol(model);
        if (binding.endsWith(':missing')) throw new NativeQualificationFailure('missing_credential');
        options.manager.assertProviderCredential(options.state(), model, input.workspaceId);
        candidate = await options.createCandidate(options.state(), { publicModelId: input.publicModelId, ...member, runId, revision: input.revision,
          ...(credential === undefined ? {} : { credential }), onFailure: (value) => { metadata = value; } });
        const { gate, ledger } = options.access.limits;
        // Refuse BEFORE minting a key or spending: all four bounded requests
        // use the gate's real candidate price and its normal cost arithmetic.
        if ((options.shared === undefined ? ledger.mode !== 'authoritative' : ledger.mode !== 'shared') || ledger.health().state !== 'ok') throw new NativeQualificationFailure();
        const deployment = candidate.runtime.deployments().find((entry) => candidate!.runtime.deploymentPrices()?.has(entry.deploymentId));
        if (deployment === undefined || deployment.model !== model.upstreamModelId) throw new NativeQualificationFailure();
        const snapshot = gate.priceSnapshot({ deploymentPrices: candidate.runtime.deploymentPrices(), catalogue: candidate.runtime.cataloguePrices() });
        const pricer = gate.pricerFor(snapshot);
        const maximumOutputTokens = Math.min(128, model.messages?.maxOutputTokens ?? 128);
        let total = 0;
        for (const inputTokens of qualificationInputBounds({ ...model, protocol, maximumOutputTokens })) {
          const cost = costCall({ key: deployment, at: Date.now(), usage: { inputTokens, outputTokens: maximumOutputTokens } }, pricer);
          if (cost.pricing !== 'priced' || cost.source !== 'deployment' || cost.version !== input.revision || !Number.isSafeInteger(cost.costNanoUsd)) throw new NativeQualificationFailure();
          total += cost.costNanoUsd;
        }
        if (!Number.isSafeInteger(total) || total > capNanoUsd) throw new NativeQualificationFailure('cap_exceeded');
        const requestIds: string[] = [];
        const handler = candidate.app;
        keyCreationStarted = true;
        await withQualificationInferenceKey({ service: options.access.service, principal: input.principal, workspaceId: input.workspaceId,
          publicModelId: input.publicModelId, protocol, capUsd: input.capUsd, sessionIdleDeadline: options.shared === undefined ? input.sessionIdleDeadline : deadline, signal,
          ...(options.shared === undefined ? {} : { durableKeyId: keyId, beforeRevoke: async () => {
            try { await candidate?.runtime.close(); candidate = undefined; await sharedAccounting?.(); }
            catch (error) { publicationUncertain = true; throw error; }
          } }),
          stillAuthorized: async () => { await authorize(); await current(); return true; },
          handler: (request) => handler.fetch(request),
        }, async (send, identity) => {
          keyResponseKnown = true;
          const bounds: { inputTokens: number; outputTokens: number; costNanoUsd: number }[] = [];
          const accounting = (nextBoundNanoUsd: number) => readSharedQualificationAccounting({ ledger, spend: options.access.spend, requestIds, ...identity,
            workspaceId: input.workspaceId, deploymentId: deployment.deploymentId, upstreamModelId: deployment.model, priceVersion: input.revision, capNanoUsd, bounds, nextBoundNanoUsd,
            priceUsage: (usage) => costCall({ key: deployment, at: Date.now(), usage }, pricer).costNanoUsd });
          if (options.shared !== undefined) sharedAccounting = () => {
            if (dispatched !== requestIds.length) throw new NativeQualificationFailure();
            return accounting(0);
          };
          await runNativeQualification({ publicModelId: input.publicModelId, protocol, maximumOutputTokens, signal, check: async (check, runCheck) => {
            const start = Date.now();
            metadata = undefined;
            responseMetadata = undefined;
            let passed = false;
            let checkReason: OperatorQualification['failure'];
            try { const value = await runCheck(); passed = true; return value; }
            catch (error) {
              failedCheck = check;
              checkReason = qualificationFailureReason(error, signal, failureMetadata());
              if (error instanceof AccessApiError) throw error;
              throw new NativeQualificationFailure(checkReason, check);
            } finally {
              const failure = failureMetadata();
              log({ event: 'qualification_check', check, ...httpMetadata(),
                ...(failure === undefined ? {} : { gatewayStatus: failure.gatewayStatus, requestId: failure.requestId, ...(failure.upstreamStatus === undefined ? {} : { upstreamStatus: failure.upstreamStatus }) }),
                latencyMs: Math.max(0, Date.now() - start), result: passed ? 'passed' : 'failed', ...(checkReason === undefined ? {} : { reason: checkReason }) });
            }
          } }, async (body) => {
            if (credential !== undefined && options.shared === undefined) await current();
            if (options.shared !== undefined) {
              await authorize();
              await current();
              const inputTokens = (new TextEncoder().encode(JSON.stringify(body)).byteLength + new TextEncoder().encode(JSON.stringify(model.upstreamModelId)).byteLength + 1024) * 2;
              const cost = costCall({ key: deployment, at: Date.now(), usage: { inputTokens, outputTokens: maximumOutputTokens } }, pricer);
              if (cost.pricing !== 'priced' || cost.source !== 'deployment' || cost.version !== input.revision || !Number.isSafeInteger(cost.costNanoUsd) || cost.costNanoUsd < 0) throw new NativeQualificationFailure();
              await accounting(cost.costNanoUsd);
              bounds.push({ inputTokens, outputTokens: maximumOutputTokens, costNanoUsd: cost.costNanoUsd });
            }
            dispatched++;
            const response = await send(body);
            const requestId = response.headers.get('x-tokedex-request-id') ?? '';
            responseMetadata = { gatewayStatus: response.status, requestId };
            requestIds.push(requestId);
            if (!response.ok) {
              await response.body?.cancel().catch(() => undefined);
              throw new NativeQualificationFailure(qualificationFailureReason(undefined, signal, metadata));
            }
            return response;
          });
          await authorize();
          await current();
          if (options.shared !== undefined) {
            if (requestIds.length !== 4) throw new NativeQualificationFailure();
            await accounting(0);
          } else await confirmQualificationAccounting({ ledger, spend: options.access.spend, requestIds, ...identity,
            workspaceId: input.workspaceId, deploymentId: deployment.deploymentId, upstreamModelId: deployment.model, priceVersion: input.revision, capNanoUsd, maximumOutputTokens });
        });
        // Revoke the exact ordinary key BEFORE enabled evidence is published.
        await publish((state) => {
          checkCurrent(state);
          const next = options.manager.finishQualification(state, input.publicModelId, { runId, credentialBinding: binding, completedAt: Date.now() }, provider);
          return options.shared === undefined ? next : { ...next, qualificationClaims: state.qualificationClaims?.filter((entry) => entry.runId !== runId || entry.ownerNonce !== ownerNonce) ?? [] };
        }, async () => {
          await authorize();
          signal.throwIfAborted();
          await current();
          // Inside the publication serialiser, before its first audit await:
          // terminal commitment wins from here. Never accept cancellation
          // while an already-computed enabled state may become durable.
          run.committing = true;
        }, input.principal);
        result = 'passed';
      } catch (error) {
        reason = qualificationFailureReason(error, signal);
        failedCheck = error instanceof NativeQualificationFailure ? error.failedCheck ?? failedCheck : failedCheck;
        // A refused publication must not become a failed-evidence write if authority recovers before cleanup.
        if (publicationRefusal !== undefined && error === publicationRefusal) throw error;
        if (options.shared !== undefined && claimed) {
          if (keyCreationStarted && !keyResponseKnown) publicationUncertain = true;
          // Close execution before read-back. Revocation has its own finally
          // in the key lifecycle and is not skipped when accounting fails.
          try { await candidate?.runtime.close(); candidate = undefined; await sharedAccounting?.(); }
          catch { publicationUncertain = true; }
          try {
            const key = claim === undefined ? undefined : await options.access.service.store.getKey(claim.keyId);
            if (key !== undefined && (!keyResponseKnown || key.status !== 'revoked')) publicationUncertain = true;
          } catch { publicationUncertain = true; }
        }
        if (claimed && !publicationUncertain) {
          // Local cleanup retains its single-writer policy. Shared cleanup
          // reauthorizes each attempt; refusal leaves the durable claim blocked.
          const failure = reason;
          await options.publish((state) => {
            const entries = state.adminConfiguration?.customModels ?? [];
            const raw = entries[customModelMemberIndex(entries, input.publicModelId, provider)];
            const model = narrowOperatorDeclaration(raw);
            if (typeof model === 'string') return state;
            if (model.qualification?.status !== 'testing' || model.qualification.runId !== runId) return state;
            if (options.shared !== undefined) checkCurrent(state, false);
            const next = options.manager.finishQualification(state, input.publicModelId, { runId, credentialBinding: options.manager.credentialBinding(state, model, options.env), completedAt: Date.now(), failure, ...(failedCheck === undefined ? {} : { failedCheck }) }, provider);
            return options.shared === undefined ? next : { ...next, qualificationClaims: state.qualificationClaims?.filter((entry) => entry.runId !== runId || entry.ownerNonce !== ownerNonce) ?? [] };
          }, options.shared === undefined ? async () => undefined : authorizeSession, input.principal, options.shared === undefined ? undefined : randomUUID());
          result = 'failed';
        }
        // Provider errors, URLs and native payloads never become control DTOs.
        if (error instanceof AccessApiError) throw error;
        throw new AccessApiError('validation_failed', signal.aborted ? 'qualification cancelled or interrupted' : 'qualification failed; the endpoint remains unavailable');
      } finally {
        try { await candidate?.runtime.close(); }
        finally { log({ event: 'qualification_end', result, ...(reason === undefined ? {} : { reason }), ...(failedCheck === undefined ? {} : { check: failedCheck }), latencyMs: Math.max(0, Date.now() - startedAt) }); active.delete(activeKey); settled(); }
      }
    },
    async cancel(publicModelId: string, runId: string, provider?: string): Promise<void> {
      const run = active.get(options.shared === undefined ? publicModelId : publicModelIdKey(publicModelId));
      if (run === undefined || run.runId !== runId || (provider !== undefined && provider !== run.provider)) throw new AccessApiError('validation_failed', options.shared === undefined ? 'the qualification run is no longer active' : 'this replica does not own an active run; a live peer or interrupted owner may hold its claim, which an operator must clear');
      if (run.committing) throw new AccessApiError('validation_failed', 'qualification is committing its terminal result; cancellation was not accepted');
      run.abort.abort();
      await run.done;
    },
    async close(): Promise<void> {
      closing = true;
      for (const run of active.values()) if (!run.committing) run.abort.abort();
      await Promise.all([...active.values()].map((run) => run.done));
    },
  };
}
