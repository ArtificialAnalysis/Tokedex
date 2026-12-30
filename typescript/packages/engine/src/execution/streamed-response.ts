import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import { streamResponse } from '@tokedex/core';
import { anthropicStreamFailure, schemaFailureAsLength, schemaFailureError } from '@tokedex/codecs/anthropic';
import { answerReport, reportsAnswer, unknownEventType } from '@tokedex/codecs/internal/answer-report';
import { fidelityReportHeader } from '../admission/fidelity.js';
import { CoolingRefusals, isKeyCoolingRefusal } from '../credentials/health/key-cooling-refusal.js';
import { MAX_BUFFERED_STREAM_BYTES, ResponseContinuationInputTooLargeError } from '../continuation/response-store-limits.js';
import type { StoredResponseContinuation } from '../continuation/response-store.js';
import { projectPublicToolStream } from '../continuation/public-tool-stream.js';
import { projectStoredCanonicalStream, withoutOpaqueContentReplayStateEvent } from '../continuation/stored-response-stream.js';
import type { CompiledToolCustodyTransaction } from '../affinity/compiled-tool-custody.js';
import {
  streamFidelityReport,
  assertCanonicalRequestBounds,
  isCandidateLocalRefusal,
  isCandidateModelStreamEvent,
  type CanonicalResponseRequest,
  type FidelityDecision,
  type FidelityDegradation,
  type FidelityIssue,
  type ModelStreamEvent,
  type InputItem,
} from '@tokedex/core/ir';
import { answerEncodingError } from '../admission/unrequested-output.js';
import { mergeResponseProjectionReport, projectResponseEvent, responseProjectionPolicy, type ResponseCarrier } from '../admission/response-projection.js';
import { callerRuns, CompletedCallHold, failedItsSchema, holdsCompletedCalls } from '../continuation/schema-failure.js';
import { CompiledGroupError, requestError, unsupportedRequestError } from '../groups/compiled-group-errors.js';
import type { TrustedStreamProjection, CompiledEnginePorts } from '../host/engine-ports.js';
import type { CompiledProjectedStreamEvent, CompiledExecutionContext } from '../host/execution-context.js';
import type { CompiledFailureClass } from '../contracts/failure-classes.js';
import type { PinServability } from '../routing/pin-servability.js';
import { snapshotExecutionContext } from '../credentials/call-context.js';
import { WalkFailures } from '../admission/candidate-refusals.js';
import { receiptMember, type CompiledServingReceipt } from '../contracts/receipts.js';
import { deepFreeze, type CompiledPublicGroup, CompiledPublicModelGroup, type CompiledPublicTarget, approvalOf, memberDeployment } from '../groups/approved-groups.js';
import { carryRequestAdmission } from '../admission/request-admission-marks.js';
import { servingResponseCarrier, groupContinuationDomain } from '../admission/replay-state.js';
import { projectPublicTermination } from '../admission/fidelity-decisions.js';
import { approvedStreamProjection } from '../admission/client-profiles.js';
import { compiledFailure, declaredModelFailure } from '../credentials/provider-failures.js';
import { assertPreservedFor, storedTurnTooLarge, type MemberEligibility } from '../admission/member-eligibility.js';
import { budgetExhausted, type RequestAttemptBudget } from '../contracts/attempt-budget.js';
import { Owners, type ForeignSide } from '../groups/owners.js';
import type { GroupDirectory } from '../loading/group-directory.js';
import type { TransportSelection } from '../routing/transport-selection.js';
import type { NativeFallback } from '../fallback/native-fallback.js';
import type { MemberRouter } from './member-router.js';
import type { CallOptions } from './call-options.js';
import type { ModelGroupScope } from '../groups/model-group-scope.js';
import type { ModelGroupPlanner } from '../routing/model-group-plan.js';
import { notifyUnleasedToolCallsServed, type CallAdmission } from './call-admission.js';
import type { ModelGroupWalk } from './model-group-walk.js';
import { observingAttempt } from './call-options.js';
import { hidesFailedResponse, reportsFailure } from './stream-failure.js';

interface StreamedResponseParts {
  readonly directory: GroupDirectory;
  readonly eligibility: MemberEligibility;
  readonly transports: TransportSelection;
  readonly pins: PinServability;
  readonly fallback: NativeFallback;
  readonly members: MemberRouter;
  readonly calls: CallOptions;
  readonly plans: ModelGroupPlanner;
  readonly admission: CallAdmission;
  readonly walk: ModelGroupWalk;
  readonly ports: Pick<CompiledEnginePorts, 'now'>;
}

/** Serves a request whose answer comes back as it is generated. */
export class StreamedResponse {
  readonly #directory: GroupDirectory;
  readonly #eligibility: MemberEligibility;
  readonly #transports: TransportSelection;
  readonly #pins: PinServability;
  readonly #fallback: NativeFallback;
  readonly #members: MemberRouter;
  readonly #calls: CallOptions;
  readonly #plans: ModelGroupPlanner;
  readonly #admission: CallAdmission;
  readonly #walk: ModelGroupWalk;
  readonly #owners: Owners<StreamedResponse>;
  readonly #ports: Pick<CompiledEnginePorts, 'now'>;

  constructor(parts: StreamedResponseParts, foreign: ForeignSide<StreamedResponse> | undefined) {
    this.#directory = parts.directory;
    this.#eligibility = parts.eligibility;
    this.#transports = parts.transports;
    this.#pins = parts.pins;
    this.#fallback = parts.fallback;
    this.#members = parts.members;
    this.#calls = parts.calls;
    this.#plans = parts.plans;
    this.#admission = parts.admission;
    this.#walk = parts.walk;
    this.#ports = parts.ports;
    this.#owners = new Owners(this, foreign);
  }

  async *streamProjected(target: CompiledPublicTarget, request: CanonicalResponseRequest, context: CompiledExecutionContext): AsyncGenerator<CompiledProjectedStreamEvent, void, void> {
    assertCanonicalRequestBounds(request);
    context = snapshotExecutionContext(context);
    if (target instanceof CompiledPublicModelGroup) {
      this.#pins.assertPinServable(target, context, request);
      yield* this.#streamModelGroup(target, request, context);
      return;
    }
    target = await this.#transports.servingTransport(target, request, context);
    this.#pins.assertPinServable(target, context, request);
    if (storedTurnTooLarge(target, context)) throw new ResponseContinuationInputTooLargeError();
    yield* this.#streamProjectedGroup(target, request, context);
  }

  async *#streamModelGroup(
    handle: CompiledPublicModelGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
  ): AsyncGenerator<CompiledProjectedStreamEvent, void, void> {
    if (request.stream === false) throw requestError('stream execution cannot admit stream: false');
    const plan = await this.#plans.modelGroupPlan(handle, carryRequestAdmission(request, { ...request, stream: true }), context, true);
    const failures = new WalkFailures(handle, plan.approved.candidates, this.#ports.now ?? Date.now);
    for (const entry of plan.admitted) {
      const scope = this.#walk.modelGroupScope(handle, plan, entry, context);
      try {
        yield* this.#owners.ofGroup(entry.candidate).#streamProjectedGroup(entry.candidate, entry.request, entry.context, scope);
        return;
      } catch (error) {
        this.#walk.modelGroupMemberFailed(plan, scope, entry.candidate, failures, error);
      }
    }
    throw failures.surfaced();
  }

  async *#streamProjectedGroup(
    group: CompiledPublicGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    scope?: ModelGroupScope,
  ): AsyncGenerator<CompiledProjectedStreamEvent, void, void> {
    const root = this.#directory.admitted(group);
    if (request.stream === false) throw requestError('stream execution cannot admit stream: false');
    const custody = await this.#admission.beginToolCustody(root, carryRequestAdmission(request, { ...request, stream: true }), context, scope);
    try {
      yield* this.#streamProjectedNative(root, custody?.request ?? request, this.#admission.toolCustodyContext(root, context, custody), custody, scope);
    } finally { await custody?.release(); }
  }

  async *#streamProjectedNative(
    group: CompiledPublicGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    custody?: CompiledToolCustodyTransaction,
    scope?: ModelGroupScope,
  ): AsyncGenerator<CompiledProjectedStreamEvent, void, void> {
    const root = this.#directory.admitted(group);
    // A ModelGroup offers the reservation to every candidate; only a
    // canonical-history candidate stores its turn, and the gateway persists any other.
    const requestedStorage = scope !== undefined && root.group.continuationPolicyId !== 'canonical-history'
      ? undefined
      : context.canonicalHistoryStorage;
    if (requestedStorage !== undefined && (
      (root.group.clientDialectId !== 'openai.responses' && context.hostStreamProjection === undefined)
      || root.group.continuationPolicyId !== 'canonical-history'
      || requestedStorage.ownerKey !== context.ownerKey
      || !Number.isSafeInteger(requestedStorage.ttlMs) || requestedStorage.ttlMs <= 0
      || !Number.isSafeInteger(requestedStorage.reservationExpiresAt) || requestedStorage.reservationExpiresAt <= requestedStorage.now()
    )) throw unsupportedRequestError('stored canonical streaming is outside the admitted continuation contract');
    // These reviewed contracts can attach unrepresentable signatures to text
    // parts. Other installed contracts retain their existing public streaming.
    const storage = root.group.operations.every((slice) => slice.replayContractId === 'google.generate-content.replay.v1'
      && slice.responseContractId === 'google.generate-content.response.v1'
      && slice.streamContractId === 'google.generate-content.stream.v1')
      ? requestedStorage : undefined;
    const bufferForCustody = storage !== undefined || custody !== undefined;
    // `streamResponse` forces this bit after routing. Do it before the
    // Group's behavior admission instead, otherwise an omitted `stream`
    // field could bypass a Group that intentionally removed streaming.
    if (request.stream === false) throw requestError('stream execution cannot admit stream: false');
    const preparedRequest = custody !== undefined
      ? this.#admission.preparedCustodyRequest(root, custody, context)
      : scope?.preparedRequest ?? this.#eligibility.preparedRequest(root, carryRequestAdmission(request, { ...request, stream: true }), context);
    // Buffered custody and stored streams project against a committed record.
    // A stateless Responses turn has none, so its frames drop the content
    // signatures Responses cannot carry as they leave, as a non-streamed
    // stateless turn does. Gemini does not need them back; a replayed call it
    // does need signed is refused or degraded when a later turn sends it.
    const withheldReplayState = !bufferForCustody && root.group.clientDialectId === 'openai.responses';
    const { unleasedToolCalls, partialToolCallHit, assertUnleasedRequest, pinnedServing, budget, namedFallbackPlan, nativeWitness, followUp } = await this.#admission.admitExecution(root, preparedRequest, context, scope, request, custody);
    let actuallyUnleased = false;
    let requestCommitted = false;
    let projection: TrustedStreamProjection | undefined;
    let projectionAttemptToken: string | undefined;
    let responseReport: FidelityDecision | undefined;
    const hostProjection = context.hostStreamProjection;
    let attemptDialectId: string | undefined;
    let servingProvider = 'provider';
    // Core and the fallback walk see the frame error itself, so an answer the
    // client API cannot hold never starts another generation. The caller gets this one.
    let undeliverable = undefined as { readonly error: unknown; readonly reported: unknown } | undefined;
    const createProjection = (): TrustedStreamProjection => approvedStreamProjection(hostProjection !== undefined
      ? hostProjection()
      : approvalOf(root).projection.createStreamProjection({
        tenantId: root.tenantId,
        group: scope === undefined ? root.group : { ...root.group, publicModelId: scope.handle.publicModelId },
        responseProjectionReport: () => streamFidelityReport(responseReport),
        ...(attemptDialectId === undefined ? {} : { providerDialectId: attemptDialectId }),
        encryptedReasoningRequested: request.include?.includes('reasoning.encrypted_content') === true,
      }));
    // A failed pre-commit attempt can have emitted lifecycle-only events and
    // then fall back within the same Group. Core is the only layer that knows
    // the actual invocation boundary, so use its opaque token rather than
    // inferring one from public events.
    const attemptProjection = (attemptToken: string): TrustedStreamProjection => {
      if (!requestCommitted && projectionAttemptToken !== attemptToken) {
        projection = createProjection();
        projectionAttemptToken = attemptToken;
      }
      return projection ??= createProjection();
    };
    const visiting = new Set<string>();
    const cooling = new CoolingRefusals(this.#ports.now ?? Date.now);
    const run = async function* (this: StreamedResponse, current: CompiledPublicGroup): AsyncGenerator<CompiledProjectedStreamEvent, void, void> {
      if (visiting.has(current.group.groupId)) throw new CompiledGroupError('fallback cycle reached at execution');
      visiting.add(current.group.groupId);
      try {
        assertPreservedFor(preparedRequest, current);
        // A retry or fallback is a new provider attempt, not a continuation of
        // a prior uncommitted projector session. This also covers a candidate-
        // less invocation terminal, which intentionally has no response.created
        // event from which a codec can infer an attempt boundary.
        if (!requestCommitted) projection = undefined;
        let lastError: unknown;
        let lastFailure: CompiledFailureClass | undefined;
        if (budgetExhausted(budget)) throw new CompiledGroupError(`Group ${current.group.groupId} exceeded its request attempt ceiling`);
        const groupBudget: RequestAttemptBudget = { maximum: current.group.totalNativeAttemptCeiling, used: 0 };
        const namedSession = this.#fallback.nativeFallbackSession(root, current, context, scope, namedFallbackPlan, nativeWitness);
        // An SDK host projector receives native replay state and owns its own public contract.
        const outputPolicy = () => hostProjection === undefined ? responseProjectionPolicy(root.group, attemptDialectId) : [];
        let admittedDecision: FidelityDecision | undefined;
        let outputCarrier: ResponseCarrier | undefined;
        let responseLosses: readonly FidelityDegradation[] = [];
        let responseNotes: readonly FidelityIssue[] = [];
        let servingDialectId: string | undefined;
        let held: { readonly attemptToken: string; readonly hold: CompletedCallHold; readonly unknownEvents: string[]; sawCall: boolean } | undefined;
        let failedTurn = false;
        const failedResponseIsFailure = hidesFailedResponse(root.group.clientDialectId);
        // Frames must be detached from the session and recursively immutable
        // before a packet can affect commitment or reach a gateway writer, so a
        // later mutable session frame cannot rewrite an accepted packet. A
        // host projection sees the native event, as its caller would, and its
        // values stay the host's own.
        const framesOf = (session: TrustedStreamProjection, event: ModelStreamEvent, publicView: ModelStreamEvent | undefined): readonly unknown[] => {
          if (reportsFailure(event, failedResponseIsFailure)) return [];
          try {
            if (hostProjection !== undefined) return Object.freeze([...session.project(event)]);
            if (publicView === undefined) return [];
            const view = projectPublicTermination(root, attemptDialectId, publicView);
            const report = streamFidelityReport(responseReport);
            const reports = report !== undefined && (view.event.type === 'response.incomplete' || (view.event.type === 'response.completed' && reportsAnswer(report)));
            return deepFreeze(structuredClone([...session.project(reports ? { ...view, fidelity: report } : view)]));
          } catch (error) {
            const output = 'item' in event.event ? [event.event.item] : event.event.type === 'response.content_part.added' ? [event.event.part] : 'response' in event.event ? event.event.response.output : [];
            undeliverable = { error, reported: answerEncodingError(error, request, output, servingProvider) };
            throw error;
          }
        };
        try {
          const projected: CompiledProjectedStreamEvent[] = [];
          const buffered: ModelStreamEvent[] = [];
          let bufferedBytes = 0;
          let selectedReceipt: CompiledServingReceipt | undefined;
          let namedTerminal: CompiledProjectedStreamEvent | undefined;
          const streamContext = {
            ...context,
            // Member-owned losses are known only after Core selects and
            // admits its effective request, before any provider frames arrive.
            onFidelityDecision: (decision: FidelityDecision) => {
              admittedDecision = decision;
              responseLosses = [];
              responseNotes = [];
              responseReport = undefined;
              context.onFidelityDecision?.(decision);
            },
            onResponseProjectionReport: (decision: FidelityDecision) => {
              admittedDecision = decision;
              responseReport = decision;
              context.onResponseProjectionReport?.(decision);
            },
            onServingReceipt: (receipt: CompiledServingReceipt) => {
              servingDialectId = receipt.kind === 'provider-managed' ? undefined : memberSlice(current.group, memberDeployment(current, receipt.serving.deploymentId)).providerDialectId;
              if (bufferForCustody) selectedReceipt = receipt;
              const serving = receipt.kind === 'provider-managed' ? undefined : this.#directory.group(receipt.serving.groupId);
              servingProvider = memberDeployment(current, receiptMember(receipt).deploymentId).providerId;
              outputCarrier = serving === undefined || receipt.kind === 'provider-managed' ? undefined : servingResponseCarrier(serving, receipt.serving.deploymentId);
              context.onServingReceipt?.(receipt);
            },
          };
          const streamOptions = {
            ...observingAttempt(current, this.#calls.callOptions(root, current, budget, groupBudget, streamContext, preparedRequest, scope, namedSession, unleasedToolCalls, () => { actuallyUnleased = true; }, custody, assertUnleasedRequest, partialToolCallHit, followUp ? 'stream' : undefined),
              (providerDialectId) => { attemptDialectId = providerDialectId; }),
            // Core picks the member after this option is set, so the attempt's own slice decides.
            classifyStreamFailure: (error: { readonly code: string }, route: { readonly deploymentId?: string }) => route.deploymentId !== undefined && memberSlice(current.group, memberDeployment(current, route.deploymentId)).providerDialectId === 'anthropic.messages' ? anthropicStreamFailure(error) : undefined,
            commitsPublicOutput: (event: ModelStreamEvent, state: { readonly continuationPersisted: boolean; readonly attemptToken: string }) => {
              // Core already latched this before calling us. Mirror the
              // irreversible state before projection can throw, otherwise the
              // compiled fallback layer could cross a persisted lease.
              const previouslyCommitted = requestCommitted;
              requestCommitted ||= state.continuationPersisted;
              if (namedSession !== undefined) {
                const wire = namedSession.projectEvent(event);
                const publicEvents = hostProjection === undefined
                  ? reportsFailure(event, failedResponseIsFailure) ? [] : deepFreeze(structuredClone([...wire]))
                  : framesOf(attemptProjection(state.attemptToken), event, event);
                const terminal = event.event.type === 'response.completed' || event.event.type === 'response.incomplete' || event.event.type === 'response.failed';
                if (terminal) {
                  if (namedTerminal !== undefined) throw new CompiledGroupError('named native stream repeated its terminal response');
                  namedTerminal = Object.freeze({ event, publicEvents, committed: publicEvents.length > 0 || requestCommitted });
                  projected.push(Object.freeze({ event, publicEvents: [], committed: requestCommitted }));
                  return requestCommitted;
                }
                const committed = publicEvents.length > 0 || requestCommitted;
                projected.push(Object.freeze({ event, publicEvents, committed }));
                requestCommitted ||= committed;
                return committed;
              }
              if (held?.attemptToken !== state.attemptToken) held = { attemptToken: state.attemptToken, hold: new CompletedCallHold(), unknownEvents: [], sawCall: false };
              // An interrupted call is absent from the terminal output.
              held.sawCall ||= event.event.type === 'response.output_item.added' && callerRuns(event.event.item);
              const failed = root.group.clientDialectId !== 'anthropic.messages' && event.event.type === 'response.incomplete' && failedItsSchema(event.event.response);
              if (failed && (held.sawCall || event.event.response.termination?.details?.['hiddenToolCall'] === true || event.event.response.output.some(callerRuns))) {
                // Core still ends this turn as served, so its usage is metered; the refusal follows once it has.
                requestCommitted = true;
                failedTurn = true;
                projected.push(Object.freeze({ event, publicEvents: [], committed: true }));
                return true;
              }
              if (failed) requestCommitted = true;
              const unknownEvent = unknownEventType(event.event);
              if (unknownEvent !== undefined) held.unknownEvents.push(unknownEvent);
              const finished = isCandidateModelStreamEvent(event) && (event.event.type === 'response.completed' || event.event.type === 'response.incomplete') ? answerReport({
                clientDialectId: root.group.clientDialectId, providerDialectId: attemptDialectId,
                responses: [event.event.response], unknownEvents: held.unknownEvents,
                // The first candidate's ending carries the usage of the whole call.
                usageReported: event.responseIndex > 0 || event.invocation?.usage != null || event.event.response.usage != null,
              }) : undefined;
              responseLosses = [...responseLosses, ...(failed ? [schemaFailureAsLength] : []), ...finished?.losses ?? []];
              responseNotes = [...responseNotes, ...finished?.notes ?? []];
              const unusual = failed || (finished !== undefined && finished.losses.length + finished.notes.length > 0);
              if (unusual && bufferForCustody) {
                if (admittedDecision === undefined) throw new CompiledGroupError('response projection has no admitted request decision');
                responseReport = mergeResponseProjectionReport(admittedDecision, responseLosses, responseNotes);
                fidelityReportHeader(responseReport);
                context.onResponseProjectionReport?.(responseReport);
              }
              if (bufferForCustody) {
                if (projectionAttemptToken !== state.attemptToken) {
                  if (previouslyCommitted) throw new CompiledGroupError('stored stream changed attempt after commitment');
                  buffered.length = 0;
                  bufferedBytes = 0;
                  projectionAttemptToken = state.attemptToken;
                }
                // The gateway supplied bounded capacity before dispatch. Keep the
                // approved projector untouched until native state is durable.
                projected.push(Object.freeze({ event, publicEvents: [], committed: state.continuationPersisted }));
                return state.continuationPersisted;
              }
              const session = attemptProjection(state.attemptToken);
              const withheld = withheldReplayState ? withoutOpaqueContentReplayStateEvent(event) : event;
              let publicEvents: readonly unknown[];
              try {
                const view = projectResponseEvent(event, outputPolicy(), outputCarrier, admittedDecision?.policy);
                if (unusual || view.degradations.length > 0) {
                  if (admittedDecision === undefined) throw new CompiledGroupError('response projection has no admitted request decision');
                  responseReport = mergeResponseProjectionReport(admittedDecision, [...responseLosses, ...view.degradations], responseNotes);
                  responseLosses = responseReport.degradations;
                  fidelityReportHeader(responseReport);
                  context.onResponseProjectionReport?.(responseReport);
                }
                const publicView = outputPolicy().length > 0 || outputCarrier?.messages ? view.publicEvent : withheld;
                publicEvents = held.hold.next(event, framesOf(session, event, publicView), holdsCompletedCalls(root.group.clientDialectId, preparedRequest, servingDialectId));
              } catch (error) {
                // Output/report failures are not provider failures and cannot start another generation.
                requestCommitted = true;
                throw error;
              }
              const committed = publicEvents.length > 0 || state.continuationPersisted;
              projected.push(Object.freeze({ event, publicEvents, committed }));
              requestCommitted ||= committed;
              return committed;
            },
          };
          for await (const event of streamResponse(this.#members.router(current, preparedRequest, context, budget, groupBudget, 'execute', scope, namedFallbackPlan, namedSession, undefined, followUp), preparedRequest, streamOptions)) {
            const next = projected.shift();
            if (next === undefined || next.event !== event) {
              throw new CompiledGroupError('trusted stream projection lost canonical event alignment');
            }
            if (namedSession !== undefined && namedTerminal?.event === event) continue;
            if (failedTurn) continue;
            if (!bufferForCustody) {
              yield next;
            } else {
              bufferedBytes += new TextEncoder().encode(JSON.stringify(event)).byteLength;
              if (bufferedBytes > MAX_BUFFERED_STREAM_BYTES) {
                requestCommitted = true;
                throw unsupportedRequestError('stored canonical stream exceeds its bounded event capacity');
              }
              buffered.push(deepFreeze(structuredClone(event)));
            }
          }
          if (projected.length !== 0) throw new CompiledGroupError('trusted stream projection retained unyielded events');
          if (failedTurn) throw schemaFailureError();
          if (namedSession !== undefined) {
            if (namedTerminal === undefined) throw new CompiledGroupError('named native stream has no terminal packet');
            context.signal?.throwIfAborted();
            // Exact wire frames are already validated/serialized. Only actual
            // provider exhaustion and successful terminal readiness permit put.
            requestCommitted = true;
            await namedSession.commitStream(namedTerminal.event);
            context.signal?.throwIfAborted();
            yield Object.freeze({ ...namedTerminal, committed: true });
          }
          if (custody !== undefined) {
            requestCommitted = true;
            context.signal?.throwIfAborted();
            const completed = buffered.flatMap((packet) => packet.event.type === 'response.completed' || packet.event.type === 'response.incomplete' ? [packet.event.response] : []);
            if (completed.length !== 1 || selectedReceipt === undefined) throw unsupportedRequestError('tool custody stream has no publishable completed response');
            const finalized = await custody.finalize({ result: { responses: [completed[0]!], coordinates: [] }, servingReceipt: selectedReceipt });
            context.signal?.throwIfAborted();
            const publicView = finalized.publicTurn === undefined ? buffered : projectPublicToolStream(buffered, finalized);
            projection = createProjection();
            const packets = publicView.map((event, index) => Object.freeze({
              event: buffered[index]!,
              publicEvents: framesOf(projection!, buffered[index]!, event),
              committed: true,
            }));
            for (const packet of packets) {
              context.signal?.throwIfAborted();
              yield packet;
            }
          }
          if (storage !== undefined) {
            // Persistence and post-persistence projection are terminal work:
            // neither may re-enter provider fallback even before public bytes.
            requestCommitted = true;
            context.signal?.throwIfAborted();
            const completed = buffered.flatMap((packet) => packet.event.type === 'response.completed' || packet.event.type === 'response.incomplete' ? [packet.event.response] : []);
            if (completed.length !== 1 || selectedReceipt === undefined || selectedReceipt.kind === 'provider-managed' || storage.now() >= storage.reservationExpiresAt) {
              throw unsupportedRequestError('stored canonical stream has no publishable completed response');
            }
            const response = completed[0]!;
            const input: readonly InputItem[] = typeof preparedRequest.input === 'string'
              ? [{ type: 'message', role: 'user', content: preparedRequest.input }]
              : Array.isArray(preparedRequest.input) ? preparedRequest.input : [];
            const createdAt = storage.now();
            const record: StoredResponseContinuation = {
              schemaVersion: 1, responseId: response.id, ownerKey: context.ownerKey,
              publicModelGroup: scope?.handle.modelGroupId ?? root.group.groupId, originDeploymentId: selectedReceipt.serving.deploymentId,
              ...(selectedReceipt.serving.credentialAffinity === undefined ? {} : { credentialAffinity: selectedReceipt.serving.credentialAffinity }),
              history: failedItsSchema(response) ? input : [...input, ...response.output], createdAt, expiresAt: createdAt + storage.ttlMs,
              compiledCanonicalHistory: {
                ...selectedReceipt.authority, groupId: root.group.groupId,
                servingGroupId: selectedReceipt.serving.groupId, deploymentId: selectedReceipt.serving.deploymentId,
                continuationDomainId: groupContinuationDomain(root.group), continuationPolicyId: 'canonical-history',
                ...(scope === undefined ? {} : { modelGroupId: scope.handle.modelGroupId }),
              },
            };
            await storage.reservation.commit(record);
            context.signal?.throwIfAborted();
            const publicView = projectStoredCanonicalStream(buffered, record);
            projection = createProjection();
            const packets = publicView.map((event, index) => Object.freeze({
              event: buffered[index]!,
              publicEvents: framesOf(projection!, buffered[index]!, event),
              committed: true,
              canonicalHistoryPersisted: true as const,
            }));
            for (const packet of packets) {
              context.signal?.throwIfAborted();
              yield packet;
            }
          }
          return;
        } catch (error) {
          namedSession?.discard();
          // Core already treats post-commit errors as terminal; retain this
          // explicit boundary because projection visibility, not a native
          // chunk, defines the public fallback point.
          if (requestCommitted) throw error;
          lastError = error;
          lastFailure = compiledFailure(error, preparedRequest, scope?.lastDeployment);
          cooling.note(error);
        }
        if (lastError === undefined) throw new CompiledGroupError(`Group ${current.group.groupId} exceeded its request attempt ceiling`);
        for (const fallback of this.#members.fallbackWalk(current, lastFailure, pinnedServing !== undefined, budget, preparedRequest, context, visiting)) {
          try {
            yield* run.call(this, fallback);
            return;
          } catch (error) {
            if (requestCommitted) throw error;
            if (isCandidateLocalRefusal(error) || (budget.used > 0 && isKeyCoolingRefusal(error))) continue;
            lastError = error;
            if (compiledFailure(error, preparedRequest, scope?.lastDeployment) !== lastFailure) throw error;
          }
        }
        throw lastError;
      } finally {
        visiting.delete(current.group.groupId);
      }
    };
    try {
      yield* run.call(this, pinnedServing ?? root);
      if (actuallyUnleased) {
        context.signal?.throwIfAborted();
        notifyUnleasedToolCallsServed(context);
      }
    } catch (failure) {
      const { error: refused, reported } = undeliverable ?? {};
      const error = refused === failure ? reported : failure;
      throw budget.used > 0 ? declaredModelFailure(error, request, budget.lastDeclaredApi) : cooling.surfaced(error, root.group.publicModelId, `Group ${root.group.groupId}`);
    } finally {
      if (scope !== undefined) scope.committed = requestCommitted;
    }
  }

  async *stream(target: CompiledPublicTarget, request: CanonicalResponseRequest, context: CompiledExecutionContext): AsyncGenerator<ModelStreamEvent, void, void> {
    for await (const projected of this.streamProjected(target, request, context)) yield projected.event;
  }
}
