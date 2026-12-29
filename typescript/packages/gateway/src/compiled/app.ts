
import {
  decodeCompiledRequest,
  decodePublicModelPath,
  encodeCompiledTokenCount,
  MAX_BUFFERED_STREAM_BYTES,
  nativeProviderFileUris,
  requestedProviderFileUris,
  type ProviderFileUri,
  type DecodedCompiledRequest,
} from '@tokedex/engine';
import { createInMemoryProviderFileStore } from '@tokedex/ports';
import { Hono, type Context } from 'hono';
import {
  compiledDiscoveryRows,
  compiledModelDetail,
  compiledModelRouting,
  compiledGoogleModels,
  createHealthTracker,
  admitDefaultCompiledRouterMetadata,
  admittedFidelityPolicy,
  CompiledPublicGroup,
  CompiledProviderConfinementError,
  CompiledProviderNotServedError,
  PROVIDER_ORDER_HEADER,
  PROVIDER_PIN_HEADER,
  providerOrderFromHeader,
  providerPinFromHeader,
  requestProviderLayer,
  providerAllowed,
  CompiledRouterMetadataError,
  fidelityReportHeader,
  fidelityReportWarranted,
  strictFidelityPolicyFromHeader,
  FIDELITY_POLICY_ECHO_HEADER,
  FIDELITY_POLICY_HEADER,
  FIDELITY_REPORT_HEADER,
  GatewayError,
  parseBatchJson,
  compiledServingRefusalError,
  type CompiledEngine,
  type CompiledBatchDispatch,
  type CompiledModelGroupAdmission,
  type CompiledServingReceipt,
  type CompiledServingKey,
} from '@tokedex/engine';
import { assertOwnedProviderFiles, GEMINI_UPLOAD_PATH, matchGeminiFilesRoute, matchHttpBatchRoute, serveGeminiFiles, serveHttpBatch } from '@tokedex/gateway-http';
import { receiptMember } from '@tokedex/engine';
import type { RouterLifecycleEvent } from '@tokedex/core';
import { CanonicalValidationError, FidelityError, streamFidelityReport, type CanonicalResponse, type FidelityDecision, type FidelityPolicy } from '@tokedex/core/ir';
import { WireParseError } from '@tokedex/codecs/openai-chat';
import { RequestBodyTooLargeError } from '../config/request-body-limit.js';
import { authenticate } from '../auth/index.js';
import { DEFAULT_WORKSPACE_ID, providerDenied, type AccessAuthResult, type InferenceAuthContext } from '../auth/access-types.js';
import { verifierRoot } from '../auth/verifier-root.js';
import { serveCompiled, withRequestedFidelity, type CompiledServingSession } from '@tokedex/engine';
import { compiledAnthropicErrorBody, compiledGoogleErrorBody } from './standard-bindings.js';
import { CompiledInputError, compiledErrorCause, compiledFailureMetadata, compiledPublicError, type CompiledPublicError } from './errors.js';
import { observabilityContextForRequest, upstreamSessionId, type ObservabilityBase } from '../observability/request-context.js';
import { sessionFields } from '../observability/observability-recorder.js';
import { attributedKeyOf, attributedOutcome, refusalOutcomeCode, refusedKeyOf } from '../observability/attribution.js';
import type { ProviderKeyAttemptRecord, RequestLogEntry, RequestLogError } from '../logging/logger.js';
import { createCompiledRequestObservation } from './observability.js';
import {
  createProviderUsageChannel,
  createStreamClock,
  hostedToolsEveryCall,
  limitsReader,
  requestEstimate,
  withUpstreamUsage,
  type Admission,
} from '../limits/port.js';
import type { PriceKey } from '../pricing/types.js';
import { registerStatusRoutes } from '../status/routes.js';
import { readJsonBody } from '../bounded-body.js';
import { inboundHops, setInboundSession, withInboundHops } from './operator/hops.js';
import { publicModelIdKey } from './operator/declarations.js';
import { operatorPublicRouteId } from './operator/route-id.js';
import { providerFallbackServedModel, providerBilledAttempts } from './billed-attempts.js';
import { responseHostedCalls } from '../pricing/hosted-calls.js';
import { requestedCacheTtlSeconds } from '../pricing/cache-ttl.js';
import { createSettlementClock, isSettlementEvent } from '../pricing/price-usage.js';
import { createPricer, takePriceSnapshot } from '../pricing/pricer.js';

import { CompiledGatewayRuntime, snapshotFor, COMPILED_CONTINUATION_RESERVATION_TTL_MS } from './app/runtime.js';
import { type CompiledGatewayDeps, snapshotGatewayInputs, withoutCallerChoices } from './app/gateway-inputs.js';
import { auditEndpointFor, geminiClient, GOOGLE_DIALECT, geminiMethodPath, modelLookupId, ANTHROPIC_DIALECT } from './app/dialect-paths.js';
import {
  authConfig,
  authorizationFor,
  credentialScopeOf,
  ownerKey,
  modelAuthorized,
  providersAllDenied,
  routeDeploymentIds,
  bearerOrApiKeyAuthorization,
} from './app/principal.js';
import { REQUEST_ID_HEADERS, TRUST_HEADER, TOKEN_COUNT_HEADER, disclosureHeaders, requestIdHeaders } from './app/response-headers.js';
import { exposureScopeOf, routedPublicIds, excludedProvidersOf, discoveryScope, visibleDiscovery, providerPriceWire } from './app/exposure.js';
import { compiledLogError, safeLog, compiledRouteLabel, observabilityEndpoint, admissionRequestDigest, cancelledLogError } from './app/audit.js';
import { openAiError, geminiV1betaRefusal, enforceBodyLimit } from './app/http-errors.js';
import { targetFor, addressFor, customMembersAdmitted } from './app/route-target.js';
import { candidatePrices, providerFallbackPrices, providerFallbackTargets } from './app/candidate-prices.js';
import { streamResponse } from './app/stream-response.js';
import { OPERATOR_INVENTORY_REFUSED } from './app/operator-inventory.js';
export interface CompiledGatewayApp {
  readonly app: Hono;
  readonly runtime: CompiledGatewayRuntime;
}

/**
 * Compiled HTTP gateway. Routes are named by trusted DialectBindings.
 *
 * Supplying `sinks` leaves the default request
 * logger on; pass a no-op `logger` to silence it.
 */
export function createCompiledGatewayApp(deps: CompiledGatewayDeps): CompiledGatewayApp {
  const inputs = snapshotGatewayInputs(deps);
  const qualificationFailure = (error: unknown, status: number, requestId: string) => {
    try { deps.onQualificationFailure?.(compiledFailureMetadata(error, status, requestId)); } catch { /* diagnostics never change execution */ }
  };
  if (inputs.audit !== undefined) for (const binding of deps.bindings) auditEndpointFor(binding);
  // Routing reads health in every composition, as the SDK's Router does: a
  // provider key pool passes over a key that just failed, earlier in the same
  // request included.
  const { health: supplied, now } = deps.compiled.ports;
  const health = supplied ?? createHealthTracker(now === undefined ? {} : { now });
  const runtime = new CompiledGatewayRuntime(deps, inputs.tenantId, health, inputs.audit !== undefined, inputs.continuationTtlMs);
  deps.onTracker?.(health);
  const app = inputs.basePath === undefined ? new Hono() : new Hono().basePath(inputs.basePath);
  const auth = authConfig(inputs.auth);
  // While user management is on, `/v1` authenticates inference keys against
  // the access snapshot rather than the master key and `auth.virtualKeys`.
  // Budgets and rate limits are judged through the gate beside it.
  const access: InferenceAuthContext | undefined = inputs.userManagement === undefined ? undefined : Object.freeze({ authority: inputs.userManagement.access, now: inputs.now });
  const limits = inputs.userManagement?.limits;
  const providerFiles = deps.providerFileStore ?? createInMemoryProviderFileStore({ now: inputs.now });
  const publicOrigin = deps.publicOrigin === undefined ? undefined : new URL(deps.publicOrigin).origin;

  // One id per request, minted here and never taken from the caller: a
  // client-chosen id would collide in the spend ledger. The log line, the
  // refusal row, the Engine's lifecycle events and every spend settlement
  // carry it, and every response returns it.
  const requestIds = new WeakMap<Context, string>();
  const requestIdOf = (context: Context): string => {
    let requestId = requestIds.get(context);
    if (requestId === undefined) requestIds.set(context, requestId = crypto.randomUUID());
    return requestId;
  };
  // The ids go into the headers a response is built from, never onto the
  // finished response: the Node server's own Response keeps an in-place edit
  // only until something rebuilds it, as a parent app's middleware or Hono's
  // answer to HEAD does. Responses Hono builds start from these prepared
  // headers; the two the handler builds itself carry them in `routeHeaders`.
  app.use('*', async (context, next) => {
    for (const name of REQUEST_ID_HEADERS) context.header(name, requestIdOf(context));
    await next();
  });
  // A path outside `basePath` reaches no middleware, only this.
  app.notFound((context) => {
    for (const name of REQUEST_ID_HEADERS) context.header(name, requestIdOf(context));
    return context.text('404 Not Found', 404);
  });

  // Google's Files API, for the Gemini SDK's `files.upload`, `list`, `get` and
  // `delete`, under this gateway's own Google key. `/v1/files` is OpenAI's
  // path too, so only a request carrying `x-goog-api-key` is Google's. Each
  // key sees only the files it uploaded, within its own ceilings; the bytes
  // pass straight through to Google. The SDK starts an upload at
  // `/upload/v1beta/files` whatever version it is set to, the one `v1beta`
  // path this gateway serves.
  app.on(['GET', 'POST', 'DELETE'], [GEMINI_UPLOAD_PATH, '/v1/files', '/v1/files/*'], async (context, next) => {
    if (!geminiClient(context.req.raw)) return next();
    const url = new URL(context.req.url);
    const path = inputs.basePath === undefined ? url.pathname : url.pathname.slice(inputs.basePath.length);
    const requestId = requestIdOf(context);
    const startedAt = inputs.now();
    const snapshot = snapshotFor(runtime);
    let routeLabel = 'compiled:gemini-files';
    let loggedError: RequestLogError | undefined;
    let admission: Admission | undefined;
    let response: Response;
    try {
      const route = matchGeminiFilesRoute(context.req.method, url, path);
      if (route === undefined) return await next();
      routeLabel = `compiled:gemini-files:${route.kind}`;
      const binding = snapshot.plan.bindings().find((installed) => installed.clientDialectId === GOOGLE_DIALECT);
      if (binding === undefined) throw new GatewayError('NotFound', 'route is not installed on this gateway');
      const principal = authenticate(authorizationFor(binding, context.req.raw), auth, inputs.authEnv, access);
      if (limits !== undefined && principal.kind === 'inference') {
        admission = limits.admit(principal, { requestId, spendsNothing: true, prices: limits.priceSnapshot({ deploymentPrices: snapshot.deploymentPrices, catalogue: snapshot.prices }) });
      }
      const credentialScope = credentialScopeOf(principal);
      response = await serveGeminiFiles(route, context.req.raw, {
        store: providerFiles,
        ownerKey: ownerKey(principal),
        account: () => snapshot.engine.providerFileAccount({
          exposureScope: exposureScopeOf(principal, () => routedPublicIds(snapshot)),
          ...excludedProvidersOf(principal, { unreviewed: false }),
          ...(credentialScope === undefined ? {} : { credentialScope }),
          signal: context.req.raw.signal,
        }),
        uploadUrl: (uploadId) => {
          const upload = new URL(url.pathname, publicOrigin ?? url.origin);
          upload.searchParams.set('upload_id', uploadId);
          return upload.href;
        },
        maxChunkBytes: inputs.maxRequestBytes === 0 ? MAX_BUFFERED_STREAM_BYTES : inputs.maxRequestBytes,
        now: inputs.now,
        signal: context.req.raw.signal,
      });
    } catch (error) {
      const publicError = compiledPublicError(error, { requestId });
      loggedError = compiledLogError(publicError, error);
      response = context.json(snapshot.errors.get(GOOGLE_DIALECT)?.encode?.(publicError) ?? compiledGoogleErrorBody(publicError), publicError.status as never);
    } finally {
      admission?.finish();
    }
    response.headers.set('cache-control', 'no-store');
    for (const name of REQUEST_ID_HEADERS) response.headers.set(name, requestId);
    safeLog(inputs.logger, {
      id: requestId, route: routeLabel, model: '', stream: false,
      status: response.status, latencyMs: Math.max(inputs.now() - startedAt, 0),
      ...(loggedError === undefined ? {} : { error: loggedError }),
    });
    return response;
  });

  app.on(['GET', 'POST'], ['/v1/batches', '/v1/batches/:id', '/v1/batches/:id/cancel', '/v1/batches/:id/results'], async (context, next) => {
    const url = new URL(context.req.url);
    const path = inputs.basePath === undefined ? url.pathname : url.pathname.slice(inputs.basePath.length);
    const route = matchHttpBatchRoute(context.req.method, path);
    if (route === undefined) return next();
    const requestId = requestIdOf(context);
    const startedAt = inputs.now();
    let response: Response;
    let loggedError: RequestLogError | undefined;
    let principal: AccessAuthResult | undefined;
    let identity: CompiledBatchDispatch | undefined;
    let refusal: unknown;
    try {
      principal = authenticate(context.req.header('authorization'), auth, inputs.authEnv, access);
      // Async jobs cannot settle into the synchronous inference budget gate.
      if (principal.kind === 'inference') throw new GatewayError('Forbidden', 'Batch is unavailable for managed inference keys');
      let body: unknown;
      let providerFileAccount: string | undefined;
      const snapshot = snapshotFor(runtime);
      const exposureScope = exposureScopeOf(principal, () => routedPublicIds(snapshot));
      // Only creation routes: reopening a job follows its receipt.
      const batchPin = route.kind === 'create' ? providerPinFromHeader(context.req.header(PROVIDER_PIN_HEADER)) : undefined;
      const batchOrder = route.kind === 'create' ? providerOrderFromHeader(context.req.header(PROVIDER_ORDER_HEADER)) : undefined;
      if (route.kind === 'create') {
        let read: Awaited<ReturnType<typeof readJsonBody>>;
        try {
          read = await readJsonBody(context.req.raw, inputs.maxRequestBytes, parseBatchJson);
        } catch (error) {
          throw new CompiledInputError(error instanceof SyntaxError ? 'InvalidJson' : 'InvalidBody');
        }
        if (read === undefined) throw new RequestBodyTooLargeError(inputs.maxRequestBytes);
        body = read.value;
        // A Gemini item may name only a file this key uploaded here, as a prompt may.
        providerFileAccount = await assertOwnedProviderFiles(nativeProviderFileUris(body), () => providerFiles, ownerKey(principal),
          () => snapshot.engine.providerFileAccount({ exposureScope, credentialScope: DEFAULT_WORKSPACE_ID, signal: context.req.raw.signal }));
      }
      response = await serveHttpBatch({
        route, body, file: url.searchParams.get('file'), engine: snapshot.engine,
        tenantId: inputs.tenantId, ownerKey: ownerKey(principal), exposureScope,
        ...(providerFileAccount === undefined ? {} : { providerFileAccount }),
        credentialScope: DEFAULT_WORKSPACE_ID,
        ...(batchPin === undefined ? {} : { providerConfinement: [requestProviderLayer(batchPin)] }),
        ...(batchOrder === undefined ? {} : { providerOrder: batchOrder }),
        receiptSecret: verifierRoot(inputs.authEnv), signal: context.req.raw.signal, now: inputs.now,
        onBatchDispatch: (selected) => { identity = selected; },
        onFailure: (failure) => {
          const message = failure.stage === 'provider_http'
            ? `Native Batch provider returned HTTP ${failure.providerStatus}`
            : failure.stage === 'transport'
              ? 'Native Batch transport failed'
              : 'Native Batch request failed';
          loggedError = { kind: 'CompiledBatch', subkind: failure.stage, code: 'batch_provider_error', message,
            ...(failure.stage === 'provider_http' ? { batchDiagnostic: failure.diagnostic } : {}),
          };
        },
      });
    } catch (error) {
      refusal = error;
      const publicError = compiledPublicError(error, { requestId });
      loggedError = compiledLogError(publicError, error);
      response = context.json(openAiError(publicError), publicError.status as never);
    }
    response.headers.set('cache-control', 'no-store');
    for (const name of REQUEST_ID_HEADERS) response.headers.set(name, requestId);
    safeLog(inputs.logger, {
      id: requestId, route: `compiled:batch:${route.kind}`, model: identity?.publicModelId ?? '', stream: false,
      ...(identity === undefined ? {} : { provider: identity.providerId, deploymentId: identity.deploymentId }),
      status: response.status, latencyMs: Math.max(inputs.now() - startedAt, 0),
      ...(loggedError === undefined ? {} : { error: loggedError }),
    });
    if (inputs.observability !== undefined && inputs.observabilityEnabled) {
      try {
        const callerContext = await observabilityContextForRequest(
          context.req, inputs.auth, inputs.authEnv, 'direct', inputs.traceByDefault, inputs.observabilityEnabled,
          principal === undefined ? '' : context.req.header('authorization'),
          access === undefined ? undefined : { kind: 'access', key: attributedKeyOf(principal) ?? refusedKeyOf(refusal) },
        );
        const observationContext = principal === undefined ? withoutCallerChoices(callerContext, inputs.traceByDefault) : callerContext;
        if (observationContext.traceEnabled !== false) {
          const pending = inputs.observability.recordBatchRequestOutcome?.({ ...observationContext, captureText: false }, {
            kind: 'batch_request_outcome', requestId, trajectoryId: observationContext.trajectoryId ?? requestId,
            ...sessionFields(observationContext.session), ...observationContext.attribution,
            operation: route.kind, startedAt: new Date(startedAt).toISOString(), responseStartedAt: new Date(inputs.now()).toISOString(),
            status: response.status, cancelled: context.req.raw.signal.aborted,
            ...(observationContext.keyHash === undefined ? {} : { keyHash: observationContext.keyHash }),
            ...(observationContext.keyLabel === undefined ? {} : { keyLabel: observationContext.keyLabel }),
            ...(identity === undefined ? {} : { model: identity.publicModelId, provider: identity.providerId, deploymentId: identity.deploymentId }),
          });
          if (pending !== undefined) void Promise.resolve(pending).catch(() => undefined);
        }
      } catch { /* observation never changes the response or consumes result bytes */ }
    }
    return response;
  });

  // The inbound hop count stays in scope for any operator egress the request causes.
  app.on('POST', '*', (context) => withInboundHops(inboundHops(context.req.raw.headers), async () => {
      const startedAt = inputs.now();
      const requestId = requestIdOf(context);
      let logged = false;
      let unleasedToolCallsServed = false;
      let providerKey: CompiledServingKey | undefined;
      let signedCredentialOrigin: CompiledServingKey['origin'] | undefined;
      let providerKeyObserved = false;
      let providerAttemptOpen = false;
      let providerSettlementTime: (() => number) | undefined;
      const providerKeyAttempts: ProviderKeyAttemptRecord[] = [];
      const finishProviderAttempt = (outcome: ProviderKeyAttemptRecord['outcome']): void => {
        if (!providerAttemptOpen) return;
        providerAttemptOpen = false;
        providerKeyAttempts.push(Object.freeze({ attempt: providerKeyAttempts.length + 1, outcome,
          ...(providerKey === undefined ? {} : { providerKey }) }));
      };
      const attemptSnapshot = () => Object.freeze([...providerKeyAttempts]);
      let failedAttemptAudit: (() => void) | undefined;
      let auditEmitted = false;
      let logContext: Pick<RequestLogEntry, 'id' | 'route' | 'model' | 'provider' | 'stream' | 'groupId' | 'modelGroupId' | 'modelGroupRefusals' | 'modelGroupAdmissions' | 'requestDigest' | 'deploymentId' | 'fidelityDegradations' | 'fidelityIssues' | 'auditFailed' | 'trust'> = {
        id: requestId, route: 'compiled:unmatched', model: '', stream: false,
      };
      const logTerminal = (status: number, error?: RequestLogError): void => {
        if (logged) return;
        logged = true;
        finishProviderAttempt(error === undefined && status < 400 ? 'completed' : 'failed');
        safeLog(inputs.logger, {
          ...logContext,
          ...(!providerKeyObserved ? {} : { providerKeyAttempts: attemptSnapshot() }),
          status,
          latencyMs: Math.max(inputs.now() - startedAt, 0),
          ...(error === undefined ? {} : { error }),
          ...(status < 400 && error === undefined && logContext.auditFailed !== true && unleasedToolCallsServed ? { tags: ['continuation.unleased_served'] as const } : {}),
        });
      };
      let outcomeRecorded = false;
      // The key that authenticated before the request was refused. With user
      // management on it names and attributes the outcome; a key refused for
      // its own state is named by its refusal instead.
      let principal: AccessAuthResult | undefined;
      let authenticatedAuthorization: string | undefined;
      let clientRequestedModel: string | undefined;
      // The body as read, once there is one: a refusal joins the session it names too.
      let originalRequest: unknown;
      const recordGatewayOutcome = async (endpoint: ObservabilityBase['endpoint'], error: CompiledPublicError, cause?: unknown): Promise<void> => {
        if (outcomeRecorded || inputs.observability === undefined || !inputs.observabilityEnabled) return;
        outcomeRecorded = true;
        try {
          const callerContext = await observabilityContextForRequest(
            context.req,
            inputs.auth,
            inputs.authEnv,
            endpoint,
            inputs.traceByDefault,
            inputs.observabilityEnabled,
            authenticatedAuthorization,
            access === undefined ? undefined : { kind: 'access', key: attributedKeyOf(principal) ?? refusedKeyOf(cause) },
            originalRequest,
          );
          // Only a caller that authenticated names the trace its refusal joins,
          // or opts it out. A request sent without a trajectory is filed under
          // its own request id, which its response returns, so a refusal before
          // authentication must not be able to join a returned id's trace; nor
          // may a credential-guessing caller hide its refusals.
          const observationContext = principal === undefined ? withoutCallerChoices(callerContext, inputs.traceByDefault) : callerContext;
          const pending = inputs.observability.recordGatewayRequestOutcome?.(
            { ...observationContext, captureText: false },
            attributedOutcome({
              kind: 'gateway_request_outcome', requestId, trajectoryId: observationContext.trajectoryId ?? requestId, ...sessionFields(observationContext.session), endpoint,
              startedAt: new Date(startedAt).toISOString(), endedAt: new Date(inputs.now()).toISOString(),
              status: error.status, code: refusalOutcomeCode(error.code), type: 'compiled_gateway',
              ...(error.status === 500 && cause !== undefined ? compiledErrorCause(cause) : {}),
            }, observationContext.attribution),
            error.status === 404 && error.code === 'model_not_found' ? clientRequestedModel : undefined,
          );
          if (pending !== undefined) void Promise.resolve(pending).catch(() => undefined);
        } catch {
          // Observability is best-effort and must never rewrite public errors.
        }
      };
      // This one snapshot includes the exact route/codec/Engine authority;
      // replacements cannot combine a new engine with an old codec closure.
      const snapshot = snapshotFor(runtime);
      const requestUrl = new URL(context.req.url);
      // Hono matched the mount prefix; installed routes lie below it.
      if (inputs.basePath !== undefined) requestUrl.pathname = requestUrl.pathname.slice(inputs.basePath.length);
      const reviewedMatch = snapshot.plan.matchRoute('POST', requestUrl);
      const operatorMatch = reviewedMatch?.unresolvedModel?.reason === 'not_served' ? snapshot.operator?.plan.matchRoute('POST', requestUrl) : undefined;
      const matched = operatorMatch?.ingress === undefined ? reviewedMatch : operatorMatch;
      const counted = matched?.countTokens === true ? matched : undefined;
      if (matched === undefined) {
        const v1beta = geminiV1betaRefusal(snapshot.errors, requestUrl.pathname);
        const error = v1beta?.error ?? compiledPublicError(new GatewayError('NotFound', 'route is not installed on this gateway'));
        await recordGatewayOutcome('direct', error);
        logTerminal(error.status, compiledLogError(error));
        const google = v1beta === undefined && (geminiMethodPath(requestUrl.pathname) || geminiClient(context.req.raw)) ? snapshot.errors.get(GOOGLE_DIALECT) : undefined;
        return context.json(v1beta?.body ?? google?.encode?.(error) ?? openAiError(error), error.status as never);
      }
      const { binding, ingress, unresolvedModel } = matched;
      logContext = { ...logContext, route: compiledRouteLabel(binding) };
      let observation: ReturnType<typeof createCompiledRequestObservation> | undefined;
      const settlementClock = createSettlementClock(() => Math.max(inputs.now(), startedAt));
      // Times a cut stream's unseen output; cut where the settlement instant is held, before cleanup.
      const streamClock = createStreamClock();
      let admission: Admission | undefined;
      let session: CompiledServingSession | undefined;
      let decoded: DecodedCompiledRequest | undefined;
      try {
        // The prices this request is priced by, taken before anything is
        // awaited: admission, every attempt's charge and the span costs read
        // this one object, whatever is edited while the request is in flight.
        const priceSources = { deploymentPrices: snapshot.deploymentPrices, catalogue: snapshot.prices };
        const prices = limits === undefined ? takePriceSnapshot(priceSources) : limits.priceSnapshot(priceSources);
        // Authenticate before accepting a potentially expensive body. Exact
        // compiled admission remains before the Engine can resolve any
        // credential, factory, or fetch port.
        const authorization = authorizationFor(binding, context.req.raw);
        const authenticated = authenticate(authorization, auth, inputs.authEnv, access);
        principal = authenticated;
        authenticatedAuthorization = authorization;
        const credentialScope = credentialScopeOf(authenticated);
        // Budgets and rate limits, before the body is read. A count route
        // (`count_tokens`, `:countTokens`) counts toward the rate limit but
        // spends nothing, so no budget binds it.
        if (limits !== undefined && authenticated.kind === 'inference') {
          admission = limits.admit(authenticated, { requestId, ...(counted === undefined ? {} : { spendsNothing: true }), prices });
        }
        const exposureScope = exposureScopeOf(authenticated, () => routedPublicIds(snapshot));
        // A model named in the URL that no routeable Group serves is answered
        // like an unknown body model on the other dialects, after authentication.
        if (unresolvedModel !== undefined) {
          clientRequestedModel = unresolvedModel.publicModelId;
          if (!modelAuthorized(authenticated, unresolvedModel.publicModelId)) {
            throw new GatewayError('Forbidden', 'API key is not authorized for this model');
          }
          if (unresolvedModel.reason === 'ambiguous') throw new GatewayError('Configuration', 'gateway route has no unique sealed request contract');
          throw new CompiledInputError('ModelNotAvailable');
        }
        const auditEndpoint = inputs.audit === undefined ? undefined : auditEndpointFor(binding);
        enforceBodyLimit(context.req.header('content-length'), inputs.maxRequestBytes);
        let requestBytes: Uint8Array | undefined;
        const requestedFidelity = strictFidelityPolicyFromHeader(context.req.header(FIDELITY_POLICY_HEADER));
        const requestedProviders = providerPinFromHeader(context.req.header(PROVIDER_PIN_HEADER));
        const requestedOrder = providerOrderFromHeader(context.req.header(PROVIDER_ORDER_HEADER));
        let body: unknown;
        let bodyBytes = 0;
        let request;
        try {
          const read = await readJsonBody(context.req.raw, inputs.maxRequestBytes).catch((error: unknown) => {
            throw error instanceof SyntaxError ? new CompiledInputError('InvalidJson') : error;
          });
          if (read === undefined) throw new RequestBodyTooLargeError(inputs.maxRequestBytes);
          originalRequest = read.value;
          requestBytes = read.bytes;
          bodyBytes = read.bytes.byteLength;
          body = admitDefaultCompiledRouterMetadata(originalRequest);
          // Some codecs retain the native body for lossless forwarding. Decode the same model we authorize.
          if (ingress === undefined && typeof body === 'object' && body !== null && 'model' in body && typeof body.model === 'string') {
            clientRequestedModel = body.model;
            const alias = snapshot.pickerAliases.get(binding.clientDialectId)?.get(body.model);
            if (alias != null) body = { ...body, model: alias };
          }
          // A metered stream always asks its upstream for usage; the audit keeps what the caller sent.
          if (admission !== undefined && counted === undefined) body = withUpstreamUsage(body);
          decoded = decodeCompiledRequest(binding, body, ingress, context.req.raw.headers, { countTokens: counted !== undefined });
          request = decoded.request;
          originalRequest = body === originalRequest ? decoded.redactedBody : decoded.redact(originalRequest);
        } catch (error) {
          if (error instanceof GatewayError || error instanceof CompiledInputError) throw error;
          if (error instanceof CompiledRouterMetadataError) throw new CompiledInputError(error.code);
          // Strict-fidelity refusals map to a 422 naming the refused fields.
          // Decoders throw without a phase, which would read as the response's.
          if (error instanceof FidelityError) throw error.phase === 'request' ? error : new FidelityError(error.issues, 'request', { cause: error });
          // Decoder refusals are ours and name a request path, never a value
          // beyond what the caller sent; any other throw stays generic.
          if (error instanceof WireParseError || error instanceof CanonicalValidationError) throw new CompiledInputError('InvalidBody', error.message);
          throw new CompiledInputError('InvalidBody');
        }
        setInboundSession(() => upstreamSessionId((name) => context.req.header(name), authorization, attributedKeyOf(authenticated), originalRequest));
        request = withRequestedFidelity(request, requestedFidelity);
        // A Gemini Files URI must belong to this caller and the same upstream credential.
        let fileAccount: ReturnType<CompiledEngine['providerFileAccount']> | undefined;
        const authorizeProviderFiles = (uris: readonly ProviderFileUri[]) => assertOwnedProviderFiles(uris, () => providerFiles, ownerKey(authenticated),
          () => fileAccount ??= snapshot.engine.providerFileAccount({ exposureScope, ...discoveryScope(authenticated), signal: context.req.raw.signal }));
        await authorizeProviderFiles(requestedProviderFileUris(request));
        if (request.background === true) throw new CompiledInputError('BackgroundExecution');
        if (typeof request.model !== 'string' || request.model === '') {
          throw new CompiledInputError('MissingModel');
        }
        const model = request.model;
        clientRequestedModel ??= model;
        if (!modelAuthorized(authenticated, model)) {
          throw new GatewayError('Forbidden', 'API key is not authorized for this model');
        }
        const addressed = targetFor(snapshot, addressFor(inputs.tenantId, binding, model), ingress, authenticated, context.req.raw.headers, counted === undefined && request.maxOutputTokens == null);
        const excludesCustomMembers = addressed.customMembers.length > 0 && !customMembersAdmitted(snapshot, addressed, authenticated, context.req.raw.headers, request);
        const routed = { ...addressed, excludesCustomMembers,
          ...(excludesCustomMembers ? { excludedCustomMembers: [...snapshot.operator?.disclosure.deployments.keys() ?? []] } : {}) };
        const { address, engine, route: target } = routed;
        // A model on a server URL has no reviewed upstream provider identity. Even
        // an origin that resembles a reviewed provider cannot prove confinement.
        // A provider-hosted model has one, and its Engine judges both.
        const serverUrl = routed.unreviewed && routed.hostedProviders === undefined;
        if (serverUrl && authenticated.kind === 'inference' && authenticated.providerConfinement?.[0] !== undefined) {
          throw new CompiledProviderConfinementError(authenticated.providerConfinement[0].source);
        }
        // A hosted pin can select any of the deployments on this client API.
        if (serverUrl && requestedProviders !== undefined) throw new CompiledProviderNotServedError(requestedProviders, [], 'not-serving');
        if (routed.hostedProviders !== undefined && requestedProviders !== undefined && !routed.hostedProviders.some((id) => requestedProviders.includes(id))) {
          throw new CompiledProviderNotServedError(requestedProviders, routed.hostedProviders, 'not-serving');
        }
        const savedOrder = routed.hostedProviders === undefined ? undefined
          : snapshot.operator?.providerOrders.get(operatorPublicRouteId(address.publicModelId, address.clientDialectId));
        const order = [...new Set([...(requestedOrder ?? []), ...(savedOrder ?? [])])];
        const providerOrder = serverUrl || order.length === 0 ? {} : { providerOrder: order };
        if (routed.unreviewed && binding.clientDialectId === 'openai.responses') {
          if (request.conversation !== undefined) {
            throw new CompiledInputError('InvalidBody', 'custom Responses endpoints do not support provider conversation selectors');
          }
          // serveCompiled owns local history and previous public response IDs.
          // The operator adapter still disables native upstream storage.
        }
        // A provider-hosted model answers Messages through the reviewed Messages projection, as a catalogue model does.
        if (serverUrl && binding.clientDialectId === 'anthropic.messages') {
          if (context.req.raw.headers.has('anthropic-beta')) throw new CompiledInputError('InvalidBody', 'custom Messages endpoints do not accept beta controls');
          const version = context.req.raw.headers.get('anthropic-version');
          if (version !== null && version !== snapshot.operator?.messagesVersions.get(address.publicModelId)) throw new CompiledInputError('InvalidBody', 'custom Messages endpoints require their configured API version');
        }
        // Judged on what this dialect's address routes to: another dialect of the model may be on other providers.
        // Custom members left out of this request neither serve nor are priced.
        const excludedCustom = (deploymentId: string | undefined) => routed.excludesCustomMembers && deploymentId !== undefined && snapshot.operator?.disclosure.deployments.has(deploymentId) === true;
        if (providersAllDenied(authenticated, routed.disclosure, routeDeploymentIds(target).filter((deploymentId) => !excludedCustom(deploymentId)))) {
          throw new GatewayError('Forbidden', 'API key is not authorized for this model');
        }
        // A router's custom member is unreviewed serving too, once it serves.
        const servedCustom = (receipt: CompiledServingReceipt | undefined) => routed.customMembers.length > 0 && receipt !== undefined && receipt.kind !== 'provider-managed'
          && snapshot.operator?.disclosure.deployments.has(receipt.serving.deploymentId) === true;
        const trustHeaders = (): Readonly<Record<string, string>> => routed.unreviewed || servedCustom(servingReceipt) ? { [TRUST_HEADER]: 'unreviewed' } : {};
        const readsStaticFacts = target.kind === 'model-group' && routed.disclosure.served.modelGroupStrategies.get(target.modelGroup.modelGroupId)?.staticFacts === true;
        let providerAccess = excludedProvidersOf(authenticated, routed, requestedProviders);
        if (admission !== undefined && limits !== undefined && counted === undefined) {
          // The budgets on the model the request names, now that it routes.
          admission.model(address.publicModelId);
          // A deployment on a provider off in the key's workspace is never dispatched, so it is not priced; a custom model's was judged above.
          let routePrices = candidatePrices(routed.disclosure, target)
            .filter((candidate) => !excludedCustom(candidate.key.deploymentId))
            .filter((candidate) => serverUrl || authenticated.kind !== 'inference' || (!providerDenied(authenticated.deniedProviders, candidate.key.provider) && providerAllowed(authenticated.providerConfinement, candidate.key.provider)))
            // A pinned request is priced on the providers it allows.
            .filter((candidate) => requestedProviders === undefined || requestedProviders.includes(candidate.key.provider));
          const estimate = requestEstimate(limits, originalRequest, bodyBytes);
          // A named model's entire primary Group may lack search or credentials, so the
          // engine selects an alternate transport. Keep every onward route in the check
          // and exclude any primary member we omit from execution too.
          if (admission.blocksUnknownPrice && estimate.hostedTools?.includes('web_search')
            && target.kind === 'group' && routePrices.length > 1) {
            const scope = { ...(credentialScope === undefined ? {} : { credentialScope }), ...providerAccess };
            const eligible = new Set(engine.admittingDeploymentIds(address, request, scope));
            const excluded = target.group.deploymentIds.filter((id) => !eligible.has(id));
            if (excluded.length > 0 && routePrices.some(({ key }) => key.deploymentId !== undefined && eligible.has(key.deploymentId))) {
              routePrices = routePrices.filter(({ key }) => key.deploymentId === undefined || !excluded.includes(key.deploymentId));
              providerAccess = { ...providerAccess, excludedDeployments: [...(providerAccess.excludedDeployments ?? []), ...excluded] };
            }
          }
          const fallbackPrices = binding.clientDialectId === 'anthropic.messages' ? providerFallbackPrices(originalRequest, routePrices) : [];
          admission.checkCandidates([...routePrices, ...fallbackPrices], estimate);
        }
        logContext = {
          ...logContext,
          model,
          ...(target.kind === 'group' ? { groupId: target.group.groupId } : { modelGroupId: target.modelGroup.modelGroupId }),
          ...(readsStaticFacts && snapshot.modelMetadataContentDigest !== undefined
            ? { modelMetadataRevision: snapshot.modelMetadataContentDigest }
            : {}),
          stream: request.stream === true,
          ...(routed.unreviewed ? { trust: 'unreviewed' as const } : {}),
        };
        // Disabled and stale admission reject before provider credentials.
        // The Group that serves this request, which a capability route may
        // make another than the address's.
        const resolved = engine.resolve(address, request, { ...(credentialScope === undefined ? {} : { credentialScope }), ...providerAccess });
        // A ModelGroup admits fidelity per candidate, in the Engine, so its
        // echo is the policy of the member that counted or served.
        const fidelityPolicy = resolved instanceof CompiledPublicGroup ? admittedFidelityPolicy(resolved, request.fidelity) : undefined;
        const fidelityEcho = (policy: FidelityPolicy | undefined): Readonly<Record<string, string>> => (
          policy === undefined ? {} : { [FIDELITY_POLICY_ECHO_HEADER]: policy }
        );
        // Core selects a deployment once, for the route that served: at
        // completion when buffered, at the first public event when streamed.
        // Its receipt names the deployment whose usage the call is priced by.
        let servingReceipt: CompiledServingReceipt | undefined;
        let terminalResponse: CanonicalResponse | undefined;
        const recorder = inputs.observabilityEnabled ? inputs.observability : undefined;
        if (recorder !== undefined || inputs.sinks.length > 0) {
          // A span costs what the ledger charges, limits on or off: the
          // deployment that served, priced from the request's one price
          // snapshot, and each attempt a provider fallback billed
          // at its own model on the dispatched ProviderApi.
          const dispatchedOf = (receipt: CompiledServingReceipt) => routed.disclosure.deployments.get(receiptMember(receipt).deploymentId);
          // The deployment the attempt that served was dispatched on, as the
          // ledger reads it from the route selection: a named fallback's
          // receipt names its target's deployment instead.
          const dispatchedKey = (): PriceKey | undefined => {
            const deploymentId = servingReceipt === undefined ? undefined : observation?.dispatchedDeploymentId();
            if (deploymentId === undefined) return undefined;
            const dispatched = routed.disclosure.deployments.get(deploymentId);
            return dispatched === undefined ? undefined : { provider: dispatched.provider, providerApiId: dispatched.providerApiId, model: dispatched.model, deploymentId };
          };
          const recorded = recorder === undefined ? undefined : {
            ...await observabilityContextForRequest(context.req, inputs.auth, inputs.authEnv, observabilityEndpoint(binding), inputs.traceByDefault, inputs.observabilityEnabled, authorization, access === undefined ? undefined : { kind: 'access', key: attributedKeyOf(authenticated) }, originalRequest),
            agentName: address.publicModelId,
            providerKeyAttempts: () => providerKeyObserved ? attemptSnapshot() : [],
            pricing: {
              pricer: limits?.pricerFor(prices) ?? createPricer(prices),
              settledAt: () => providerSettlementTime?.() ?? observation?.settledAt(),
              key: (): PriceKey | undefined => {
                const dispatched = servingReceipt === undefined ? undefined : dispatchedOf(servingReceipt);
                if (servingReceipt?.kind !== 'provider-managed' || dispatched === undefined) return dispatched;
                return { provider: dispatched.provider, providerApiId: dispatched.providerApiId, model: servingReceipt.serving.model };
              },
              dispatchedKey,
              billedAttempts: () => {
                // An attempt the provider left unnamed is the dispatched model's, as the ledger reads it.
                const dispatched = dispatchedKey() ?? (servingReceipt === undefined ? undefined : dispatchedOf(servingReceipt));
                return dispatched === undefined ? undefined : providerBilledAttempts(terminalResponse, dispatched.model);
              },
              hostedCalls: () => responseHostedCalls(terminalResponse, hostedToolsEveryCall(observation?.dispatchedRequest())),
              cacheTtlSeconds: () => {
                const dispatched = observation?.dispatchedRequest();
                return dispatched === undefined ? undefined : requestedCacheTtlSeconds(dispatched);
              },
            },
          };
          const recorderSink = recorded === undefined ? undefined : recorder?.sinkFor(recorded);
          observation = createCompiledRequestObservation(
            recorderSink === undefined ? inputs.sinks : [...inputs.sinks, recorderSink],
            recorded === undefined ? undefined : recorder?.observerFor?.(recorded),
            settlementClock,
          );
        }
        const owner = ownerKey(authenticated);
        let admittedFidelity: FidelityDecision | undefined;
        let responseProjectionReport: FidelityDecision | undefined;
        const observeDecision = (decision: FidelityDecision) => {
          admittedFidelity = decision;
          responseProjectionReport = undefined;
          const { fidelityDegradations: _previous, fidelityIssues: _issues, ...rest } = logContext;
          const codes = (decision.issues ?? []).flatMap((issue) => issue.code === undefined ? [] : [issue.code]);
          logContext = {
            ...rest,
            ...(decision.degradations.length ? { fidelityDegradations: decision.degradations.map((entry) => entry.code) } : {}),
            ...(codes.length ? { fidelityIssues: codes } : {}),
          };
        };
        const observeProjection = (decision: FidelityDecision) => {
          responseProjectionReport = decision;
          logContext = { ...logContext, fidelityDegradations: decision.degradations.map((entry) => entry.code) };
        };
        // Use the caller's policy for visibility and the winning route's decision for content.
        const reportHeaders = (decision: FidelityDecision | undefined) => (
          fidelityReportWarranted(decision, request.fidelity) ? { [FIDELITY_REPORT_HEADER]: fidelityReportHeader(decision) } : {}
        );
        if (counted !== undefined) {
          const count = await engine.countTokens(address, request, {
            onFidelityDecision: observeDecision,
            onResponseProjectionReport: observeProjection,
            secrets: decoded.secrets,
            authorizeProviderFiles,
            ownerKey: owner,
            ...(credentialScope === undefined ? {} : { credentialScope }),
            exposureScope,
            ...providerAccess,
            ...providerOrder,
            signal: context.req.raw.signal,
          });
          const answer = encodeCompiledTokenCount(binding, count);
          const reports = reportHeaders(responseProjectionReport ?? admittedFidelity);
          logTerminal(200);
          admission?.finish();
          decoded.dispose();
          return context.json(answer, 200, {
            ...admission?.headers,
            ...fidelityEcho(fidelityPolicy ?? count.policy),
            ...reports,
            ...(count.estimated ? { [TOKEN_COUNT_HEADER]: 'estimated' } : {}),
          });
        }
        // The meter prices each attempt by the deployment it selected: its
        // sealed provider and upstream model, whatever the lifecycle calls it,
        // and charges one that reports no usage, when the request names no
        // maximum, the output that deployment declares it produces. A
        // provider fallback's billed attempts are each priced at their own
        // model on that provider, and one cut off before Anthropic reports
        // them is charged for every target it may have tried.
        const fallbackTargets = binding.clientDialectId === 'anthropic.messages' ? providerFallbackTargets(originalRequest) : [];
        const providerUsage = admission !== undefined && request.stream === true ? createProviderUsageChannel() : undefined;
        const rawControls = typeof originalRequest === 'object' && originalRequest !== null ? originalRequest as Record<string, unknown> : {};
        const defaultTier = request.serviceTier == null && rawControls['service_tier'] == null && rawControls['serviceTier'] == null
          && rawControls['speed'] == null && rawControls['inference_geo'] == null;
        const canUseStreamCutPolicy = admission !== undefined && request.stream === true && !routed.unreviewed && defaultTier
          && (request.candidateCount ?? 1) === 1 && routed.disclosure.streamCutPolicies.size > 0;
        const meter = admission?.observer({
          providerKey: () => providerKey,
          signedCredentialOrigin: () => signedCredentialOrigin,
          settlementClock,
          keyFor: (event) => {
            const deploymentId = event.stage === 'route-select' ? event.route.deploymentId : undefined;
            return deploymentId === undefined ? undefined : routed.disclosure.deployments.get(deploymentId);
          },
          billedAttempts: (response, dispatched) => providerBilledAttempts(response, dispatched.model),
          servedModel: (response, dispatched) => providerFallbackServedModel(response, dispatched.model, fallbackTargets),
          ...(fallbackTargets.length === 0 ? {} : { providerFallbacks: fallbackTargets }),
          outputCeiling: (deploymentId) => routed.disclosure.outputCeilings.get(deploymentId),
          ...(routed.disclosure.largestOutputCeiling === undefined ? {} : { largestOutputCeiling: routed.disclosure.largestOutputCeiling }),
          streamed: request.stream === true,
          streamClock,
          streamCutPolicyFor: (route) => {
            if (!canUseStreamCutPolicy || route.deploymentId === undefined || route.operationId === undefined) return undefined;
            const policy = routed.disclosure.streamCutPolicies.get(route.deploymentId);
            return policy?.wireModelId === route.model ? policy.operations.get(route.operationId) : undefined;
          },
          ...(providerUsage === undefined ? {} : { providerUsage }),
          reasoningEnabled: (deploymentId) => routed.disclosure.reasoning.get(deploymentId),
        });
        const traceObserver = observation?.observer;
        const meteredObserver = meter === undefined
          ? undefined
          : traceObserver === undefined
            ? meter
            : (event: Parameters<typeof meter>[0]) => {
                meter(event);
                traceObserver(event);
              };
        const observed = meteredObserver ?? traceObserver;
        let selectedEvent: Extract<RouterLifecycleEvent, { stage: 'route-select' }> | undefined;
        let submitEvent: Extract<RouterLifecycleEvent, { stage: 'pre-submit' }> | undefined;
        const observer = (event: RouterLifecycleEvent): void => {
          if (event.stage === 'route-select') selectedEvent = event;
          if (event.stage === 'pre-submit') {
            finishProviderAttempt('cancelled');
            providerKey = undefined;
            signedCredentialOrigin = undefined;
            providerAttemptOpen = true;
            submitEvent = event;
            providerSettlementTime = settlementClock(event);
          }
          if (isSettlementEvent(event)) settlementClock.settle();
          if (event.stage === 'completion') finishProviderAttempt('result' in event
            && event.result.responses.some((response) => response.status === 'failed') ? 'failed' : 'completed');
          if (event.stage === 'error') finishProviderAttempt(context.req.raw.signal.aborted ? 'cancelled' : 'failed');
          observed?.(event);
        };
        // Raw capture follows audit: without an audit sink nothing native is kept.
        let nativeBody: unknown;
        const nativeEvents: unknown[] = [];
        // The Engine bounds what it hands over; past the bound the record is marked incomplete.
        let nativeEventsTruncated = false;
        failedAttemptAudit = () => {
          if (auditEmitted || inputs.audit === undefined || auditEndpoint === undefined || !providerKeyObserved) return;
          auditEmitted = true;
          try {
            inputs.audit({ id: requestId, provider: logContext.provider ?? '', endpoint: auditEndpoint, originalRequest,
              providerKeyAttempts: attemptSnapshot(), originalResponseIncomplete: true });
          } catch (error) {
            logContext = { ...logContext, auditFailed: true };
            throw error;
          }
        };
        session = await serveCompiled({
          signal: context.req.raw.signal,
          dispose: decoded.dispose,
          sanitizeError: decoded.sanitizeError, redact: decoded.redact,
          engine,
          plan: routed.operatorPlan ?? snapshot.plan,
          pairedTarget: routed.pairedTarget,
          binding,
          address,
          target,
          request,
          ownerKey: owner,
          searchReplaySecret: () => verifierRoot(inputs.authEnv),
          exposureScope,
          ...providerAccess,
          ...providerOrder,
          // Tool custody needs a keyed owner: a virtual or inference key, never
          // the shared master namespace.
          ...(authenticated.kind !== 'master' && authenticated.keyId !== undefined && inputs.publicToolReplayStore !== undefined ? {
            toolCustody: { ownerKey: owner, store: inputs.publicToolReplayStore, now: inputs.now, ttlMs: inputs.continuationTtlMs },
          } : {}),
          continuation: {
            store: inputs.responseContinuations,
            now: inputs.now,
            ttlMs: inputs.continuationTtlMs,
            reservationTtlMs: Math.min(inputs.continuationTtlMs, COMPILED_CONTINUATION_RESERVATION_TTL_MS),
          },
          context: {
            secrets: decoded.secrets,
            authorizeProviderFiles,
            ...(credentialScope === undefined ? {} : { credentialScope }),
            onProviderKeyAttempt: () => { providerKeyObserved = true; },
            onProviderKeySigned: (key: CompiledServingKey) => {
              providerKeyObserved = true;
              providerKey = Object.freeze({ id: key.id, slot: key.slot, origin: key.origin });
              signedCredentialOrigin = key.origin;
            },
            ...(canUseStreamCutPolicy ? { onCredentialSigned: (origin: CompiledServingKey['origin']) => { signedCredentialOrigin = origin; } } : {}),
            onProviderKeyRetry: (error) => {
              if (submitEvent === undefined || selectedEvent === undefined) return;
              // Core sees one provider invocation. Only the meter gets the inner
              // failed attempt and replacement; health retains its existing key reports.
              settlementClock.settle();
              meter?.({ ...submitEvent, stage: 'error', error, durationMs: 0 });
              finishProviderAttempt('failed');
              providerKey = undefined;
              signedCredentialOrigin = undefined;
              providerAttemptOpen = true;
              meter?.(selectedEvent);
              submitEvent = { ...submitEvent, at: new Date(inputs.now()).toISOString() };
              providerSettlementTime = settlementClock(submitEvent);
              meter?.(submitEvent);
            },
            onUnleasedToolCallsServed: () => { unleasedToolCallsServed = true; },
            ...(providerUsage === undefined ? {} : { observeUsage: providerUsage.report }),
            ...(inputs.audit === undefined ? {} : {
              captureRaw: (raw: unknown) => { nativeBody = decoded!.redact(raw); },
              captureRawEvent: (raw: unknown) => { nativeEvents.push(decoded!.redact(raw)); },
              onRawEventsTruncated: () => { nativeEventsTruncated = true; },
            }),
            onServingReceipt: (receipt: CompiledServingReceipt) => {
              servingReceipt = receipt;
              logContext = {
                ...logContext,
                ...(servedCustom(receipt) ? { trust: 'unreviewed' as const } : {}),
                deploymentId: receiptMember(receipt).deploymentId, ...(receipt.kind === 'provider-managed' || receipt.serving.modelGroupId === undefined ? {} : { groupId: receipt.serving.groupId }),
              };
            },
            includeModelGroupMemberFidelity: inputs.modelGroupAdmissionLog,
            onModelGroupAdmission: (outcomes: readonly CompiledModelGroupAdmission[]) => {
              if (!outcomes.some((outcome) => outcome.admitted)) {
                logContext = { ...logContext, modelGroupRefusals: outcomes.map((outcome) => ({ groupId: outcome.groupId, code: outcome.code ?? 'refused' })) };
              }
              if (!inputs.modelGroupAdmissionLog || requestBytes === undefined) return;
              logContext = {
                ...logContext,
                requestDigest: admissionRequestDigest(context.req.method, new URL(context.req.raw.url).pathname, requestedFidelity, requestBytes),
                modelGroupAdmissions: outcomes.map((outcome) => ({
                  groupId: outcome.groupId,
                  admitted: outcome.admitted,
                  ...(outcome.members === undefined ? {} : { members: outcome.members }),
                  ...(outcome.admitted ? {} : { code: outcome.code ?? 'refused' }),
                })),
              };
            },
            onFidelityDecision: observeDecision,
            onResponseProjectionReport: observeProjection,
            requestIdOverride: requestId,
            ...(observer === undefined ? {} : { observer }),
          },
          refusal: compiledServingRefusalError,
        });
        const served = session;
        // The report is keyed off the requested policy, so an absent header
        // discloses only what changed upstream.
        const routeHeaders = (): Record<string, string> => {
          const reason = servingReceipt === undefined || servingReceipt.kind === 'provider-managed' ? undefined
            : routed.apiSelections?.get(servingReceipt.serving.deploymentId);
          return {
            ...(reason === undefined ? {} : { 'x-tokedex-api-selection': reason }),
            ...disclosureHeaders(routed.disclosure, servingReceipt, snapshot.modelMetadataContentDigest),
            // Each tried candidate reports its decision; the last is the serving member's.
            ...fidelityEcho(fidelityPolicy ?? admittedFidelity?.policy),
            ...reportHeaders(served.fidelityDecision()),
            ...(admission === undefined ? {} : admission.headers),
            ...trustHeaders(),
            ...requestIdHeaders(requestId),
          };
        };
        const audit = (responseId: string | undefined, originalResponse: unknown, incomplete = false, receipt: CompiledServingReceipt | undefined = servingReceipt): void => {
          if (inputs.audit === undefined || auditEndpoint === undefined) return;
          auditEmitted = true;
          const served = receipt === undefined || receipt.kind === 'provider-managed' ? undefined : routed.disclosure.deployments.get(receipt.serving.deploymentId);
          try {
            inputs.audit({
              id: responseId ?? logContext.id, provider: receipt?.kind === 'provider-managed' ? receipt.serving.provider : served?.provider ?? '', endpoint: auditEndpoint, originalRequest,
              ...(!providerKeyObserved ? {} : { providerKeyAttempts: attemptSnapshot() }),
              ...(originalResponse === undefined ? {} : { originalResponse }),
              ...(incomplete ? { originalResponseIncomplete: true as const } : {}),
            });
          } catch (error) {
            logContext = { ...logContext, auditFailed: true };
            throw error;
          }
        };
        if (request.stream === true) {
          let streamResponseId: string | undefined;
          // Audited once, when the native stream is complete: at its terminal
          // event, before that event's frames are sent, so a throwing sink
          // ends the stream with the dialect's in-band error. A stream that
          // ends early after commitment is audited with what arrived, and a
          // throwing sink can then only be logged.
          let streamAudited = false;
          const auditStream = (incomplete: boolean, receipt?: CompiledServingReceipt): void => {
            if (streamAudited) return;
            streamAudited = true;
            audit(streamResponseId, [...nativeEvents], incomplete || nativeEventsTruncated, receipt);
          };
          const auditAfterCommit = (incomplete: boolean): void => {
            try { auditStream(incomplete); } catch { /* `audit` flagged the log entry */ }
          };
          return await streamResponse(
            binding,
            snapshot.errors.get(binding.clientDialectId),
            (signal) => served.stream(signal, {
              beforeNativeContinuationCommit: (response, receipt) => {
                streamResponseId = response.id;
                auditStream(false, receipt);
              },
            }),
            context.req.raw.signal,
            routeHeaders,
            (packet) => {
              const lifecycle = packet.event.event;
              if (lifecycle.type === 'response.created') streamResponseId = lifecycle.response.id;
              const completed = lifecycle.type === 'response.completed' || lifecycle.type === 'response.incomplete';
              if (completed || lifecycle.type === 'response.failed' || lifecycle.type === 'invocation.completed') {
                settlementClock.settle();
                finishProviderAttempt(lifecycle.type === 'response.failed' ? 'failed' : 'completed');
                auditStream(false);
              }
              if (completed) {
                terminalResponse = lifecycle.response;
                observation?.completeResponse(lifecycle.response);
              }
              // The client receives the failure in the stream; the record says so too.
              if (lifecycle.type === 'response.failed') observation?.completeResponse(lifecycle.response);
            },
            (error, committed) => {
              settlementClock.settle();
              finishProviderAttempt('failed');
              observation?.fail(error);
              if (!committed) return;
              auditAfterCommit(true);
              qualificationFailure(error, 200, requestId);
              logTerminal(200, compiledLogError(compiledPublicError(error), error));
            },
            (committed) => {
              streamClock.cut();
              settlementClock.settle();
              finishProviderAttempt('cancelled');
              observation?.cancel();
              if (!committed) return;
              auditAfterCommit(true);
              logTerminal(200, cancelledLogError);
            },
            () => { void served.close(); admission?.finish(); },
            () => {
              auditAfterCommit(false);
              logTerminal(200);
            },
            requestId,
            () => streamFidelityReport(responseProjectionReport),
          );
        }
        const { json, publicResult, nativeResult, finalized } = await served.respond(context.req.raw.signal, {
          beforeNativeContinuationCommit: (response, receipt) => {
            if (receipt.kind === 'provider-managed') {
              try {
                const headers = new Headers({ 'x-tokedex-model': receipt.serving.model });
                if (headers.get('x-tokedex-model') !== receipt.serving.model) throw new TypeError('serving identity was normalized');
              } catch {
                throw new FidelityError([{ path: '$.model', feature: 'observed serving identity cannot be disclosed exactly', fidelity: 'unsupported' }], 'response');
              }
            }
            audit(response.id, nativeBody, false, receipt);
          },
        });
        const headers = { 'Content-Type': 'application/json; charset=UTF-8', ...routeHeaders() };
        if (!finalized) audit(publicResult.responses[0]?.id, nativeBody);
        terminalResponse = nativeResult.responses[0];
        // Built before the sinks and the log hear of success: a header value the runtime refuses is not a served response.
        const response = new Response(json, { headers });
        observation?.complete(nativeResult);
        admission?.finish();
        logTerminal(200);
        return response;
      } catch (error) {
        const cancelled = context.req.raw.signal.aborted;
        if (cancelled) streamClock.cut();
        settlementClock.settle();
        error = decoded?.sanitizeError(error) ?? error;
        await session?.close();
        decoded?.dispose();
        finishProviderAttempt(cancelled ? 'cancelled' : 'failed');
        if (cancelled) observation?.cancel();
        else observation?.fail(error);
        admission?.finish();
        try { failedAttemptAudit?.(); } catch { /* audit failure is recorded without replacing the original failure */ }
        if (cancelled) {
          // The client disconnected before an HTTP status was committed.
          const response = new Response(null, { status: 499, headers: requestIdHeaders(requestId) });
          logTerminal(response.status, cancelledLogError);
          return response;
        }
        const publicError = compiledPublicError(error, { providerReason: inputs.upstreamErrorMessages, requestId });
        qualificationFailure(error, publicError.status, requestId);
        // Provider/attempt records begin at Engine pre-submit. Until then this
        // is one truthful gateway request outcome, not a fabricated LLM span.
        if (!observation?.hasProviderIdentity()) await recordGatewayOutcome(observabilityEndpoint(binding), publicError, error);
        logTerminal(publicError.status, compiledLogError(publicError, error));
        const body = snapshot.errors.get(binding.clientDialectId)?.encode?.(publicError) ?? openAiError(publicError);
        const headers = {
          ...publicError.headers,
          ...(publicError.retryAfter === undefined ? {} : { 'Retry-After': publicError.retryAfter }),
        };
        return Object.keys(headers).length === 0 ? context.json(body, publicError.status as never) : context.json(body, publicError.status as never, headers);
      }
  }));

  // Claude Code probes this before its first turn and reports connection
  // trouble on a 404. It needs no credential and discloses nothing.
  app.get('/api/hello', (context) => context.body(null, 200));

  registerStatusRoutes(app, { release: inputs.release, ...(inputs.readiness === undefined ? {} : { readiness: inputs.readiness }), degraded: () => runtime.degraded() });

  // Google's SDK also lists and reads models, files and caches under the
  // version it is set to; tell it the same thing a refused POST hears.
  app.on(['GET', 'DELETE', 'PATCH', 'PUT'], '/v1beta/*', (context, next) => {
    const v1beta = geminiV1betaRefusal(snapshotFor(runtime).errors, new URL(context.req.url).pathname.slice(inputs.basePath?.length ?? 0));
    return v1beta === undefined ? next() : context.json(v1beta.body, v1beta.error.status as never);
  });

  // Google's model discovery, for the Gemini SDK's `models.list` and
  // `models.get`, which share `/v1/models` with OpenAI's list: a request that
  // carries `x-goog-api-key` is Google's. It answers the google-dialect models
  // `/v1/models` would show the same key, as Gemini API `Model`s, behind the
  // Gemini binding's own credential carrier. Every visible model fits one
  // page, so `pageSize`, `pageToken` and `filter` are ignored and no
  // `nextPageToken` is returned. A model that is absent and one the key may
  // not see answer the same 404.
  const googleModels = (context: Context, model: string | undefined): Response => {
    const snapshot = snapshotFor(runtime);
    const binding = snapshot.plan.bindings().find((installed) => installed.clientDialectId === GOOGLE_DIALECT);
    if (binding === undefined) {
      const error = compiledPublicError(new GatewayError('NotFound', 'route is not installed on this gateway'));
      return context.json(compiledGoogleErrorBody(error), error.status as never);
    }
    try {
      const principal = authenticate(authorizationFor(binding, context.req.raw), auth, inputs.authEnv, access);
      const { entries, unreviewed } = visibleDiscovery(snapshot, principal);
      const google = (entry: { readonly clientDialectId: string }) => entry.clientDialectId === GOOGLE_DIALECT;
      const models = [
        ...compiledGoogleModels(entries.filter(google), (entry) => snapshot.plan.servedTemplateRoutes(GOOGLE_DIALECT, entry.publicModelId)),
        ...compiledGoogleModels(unreviewed.filter(google), (entry) => snapshot.operator?.plan.servedTemplateRoutes(GOOGLE_DIALECT, entry.publicModelId) ?? [], 'Tokedex custom model (unreviewed)'),
      ];
      if (model === undefined) return context.json({ models });
      const publicModelId = decodePublicModelPath(model);
      const found = models.find((entry) => entry.baseModelId === publicModelId);
      if (found === undefined) throw new CompiledInputError('ModelNotAvailable');
      return context.json(found);
    } catch (error) {
      const publicError = compiledPublicError(error, { requestId: requestIdOf(context) });
      const body = snapshot.errors.get(GOOGLE_DIALECT)?.encode?.(publicError) ?? compiledGoogleErrorBody(publicError);
      return context.json(body, publicError.status as never);
    }
  };
  // Discovery is deliberately public-route filtered while the inventory below
  // remains an authenticated operator view of unsupported/disabled Groups.
  const publicModels = (context: Context, model: string | undefined): Response => {
    const request = context.req.raw;
    const anthropic = model !== undefined && (request.headers.has('anthropic-version') || request.headers.has('x-api-key'));
    const snapshot = snapshotFor(runtime);
    try {
      const principal = authenticate(bearerOrApiKeyAuthorization(request), auth, inputs.authEnv, access);
      const { entries, unreviewed } = visibleDiscovery(snapshot, principal);
      const batchCapabilities = (entry: typeof entries[number]) => (entry.nativeBatch ?? []).map((capability) => principal.kind === 'inference'
        ? { ...capability, available: false, unavailableReason: 'managed-key-unavailable' }
        : capability);
      if (model !== undefined) {
        const publicModelId = modelLookupId(model);
        const matches = [...entries, ...unreviewed].filter((entry) => entry.publicModelId === publicModelId);
        // The shared list can contain one row per dialect. Prefer the client's
        // dialect, then keep every model ID the shared list advertises retrievable.
        const inDialect = (dialect: string) => matches.find((row) => row.clientDialectId === dialect);
        const dialect = context.req.query('client_dialect_id');
        const preferred = anthropic ? inDialect(ANTHROPIC_DIALECT) : inDialect('openai.chat-completions') ?? inDialect('openai.responses');
        const entry = dialect === undefined ? preferred ?? matches[0] : inDialect(dialect);
        if (entry === undefined) throw new CompiledInputError('ModelNotAvailable');

        const reviewed = entries.includes(entry);
        const row = compiledDiscoveryRows([entry], batchCapabilities).data[0]!;
        const trust = reviewed ? {} : { trust: 'unreviewed' };
        // A model's providers and routing; a router's members list their own at their own ids.
        const routingStrategyId = 'routingStrategyId' in entry ? entry.routingStrategyId : undefined;
        const profiles = !reviewed || 'modelGroupId' in entry ? [] : snapshot.engine.deploymentProfiles(discoveryScope(principal));
        const detail = !reviewed || 'modelGroupId' in entry ? {} : compiledModelDetail(
          entry.publicModelId,
          profiles,
          routingStrategyId === undefined ? undefined : compiledModelRouting(routingStrategyId, entry.deploymentIds, profiles, snapshot.operatorRouted.has(entry.groupId) ? 'operator' : 'catalogue'),
          (profile) => providerPriceWire(snapshot.prices?.route({ provider: profile.providerId, providerApiId: profile.providerApiId, model: profile.upstreamModelId, deploymentId: profile.deploymentId })?.prices),
        );
        if (!anthropic) return context.json({ ...row, ...trust, ...detail });
        return context.json({
          id: row.id, type: 'model', display_name: row.id, created_at: new Date(row.created * 1_000).toISOString(),
          capabilities: null, max_input_tokens: row.max_input_tokens ?? null, max_tokens: entry.clientProfile?.maxOutputTokens ?? null,
          client_dialect_id: row.client_dialect_id, native_batch: row.native_batch,
          ...(row.context_window === undefined ? {} : { context_window: row.context_window }),
          ...(row.provider_ids === undefined ? {} : { provider_ids: row.provider_ids }),
          ...trust,
          ...detail,
        });
      }
      const listing = compiledDiscoveryRows(entries, batchCapabilities);
      // A provider-hosted model names its provider, as a catalogue model does; a server-URL one has none to name.
      const unreviewedRows = unreviewed.map((entry) => ({
        id: entry.publicModelId, object: 'model', client_dialect_id: entry.clientDialectId,
        ...(snapshot.operator?.hostedModels.has(publicModelIdKey(entry.publicModelId)) === true && entry.readyProviderIds !== undefined ? { provider_ids: entry.readyProviderIds } : {}),
        trust: 'unreviewed',
      }));
      return context.json({ ...listing, data: [...listing.data, ...unreviewedRows] });
    } catch (error) {
      const publicError = compiledPublicError(error, { requestId: requestIdOf(context) });
      const body = anthropic
        ? snapshot.errors.get(ANTHROPIC_DIALECT)?.encode?.(publicError) ?? compiledAnthropicErrorBody(publicError)
        : openAiError(publicError);
      return context.json(body, publicError.status as never);
    }
  };
  app.get('/v1/models/*', (context, next) => {
    const path = new URL(context.req.url).pathname.slice(inputs.basePath?.length ?? 0);
    if (path === '/v1/models') return next();
    const model = path.slice('/v1/models/'.length);
    return geminiClient(context.req.raw) ? googleModels(context, model) : publicModels(context, model);
  });
  app.get('/v1/models', (context) => geminiClient(context.req.raw) ? googleModels(context, undefined) : publicModels(context, undefined));

  // What the calling key's budgets and rate limits look like now, with only
  // its own and its user's amounts. Served only while user management is on,
  // to a key in either carrier `/v1/models` takes.
  if (limits !== undefined) {
    app.get('/v1/limits', (context) => {
      try {
        const key = limitsReader(authenticate(bearerOrApiKeyAuthorization(context.req.raw), auth, inputs.authEnv, access));
        return context.json(limits.selfView(key), 200, { 'Cache-Control': 'no-store' });
      } catch (error) {
        const publicError = compiledPublicError(error, { requestId: requestIdOf(context) });
        return context.json(openAiError(publicError), publicError.status as never);
      }
    });
  }

  app.get('/v1/compiled/groups', (context) => {
    try {
      const principal = authenticate(context.req.header('authorization'), auth, inputs.authEnv, access);
      // With user management on only an inference key gets this far, and the
      // inventory is the control plane's to serve.
      if (principal.kind === 'inference') return context.json(openAiError(OPERATOR_INVENTORY_REFUSED), OPERATOR_INVENTORY_REFUSED.status);
      if (principal.kind !== 'master') throw new GatewayError('Forbidden', 'master key required for compiled group inventory');
      return context.json(runtime.inventoryView());
    } catch (error) {
      const publicError = compiledPublicError(error, { requestId: requestIdOf(context) });
      return context.json(openAiError(publicError), publicError.status as never);
    }
  });
  app.get('/v1/compiled/custom-models', (context) => {
    try {
      const principal = authenticate(context.req.header('authorization'), auth, inputs.authEnv, access);
      // As for the inventory: with user management on, the control plane serves it.
      if (principal.kind === 'inference') return context.json(openAiError(OPERATOR_INVENTORY_REFUSED), OPERATOR_INVENTORY_REFUSED.status);
      if (principal.kind !== 'master') throw new GatewayError('Forbidden', 'master key required for custom model status');
      return context.json({ customModels: runtime.customModels() });
    } catch (error) {
      const publicError = compiledPublicError(error, { requestId: requestIdOf(context) });
      return context.json(openAiError(publicError), publicError.status as never);
    }
  });

  return { app, runtime };
}
