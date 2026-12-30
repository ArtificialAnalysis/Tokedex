import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import { orderByProviders } from '../groups/provider-pin.js';
import { emulatesStopSequences, stopEmulatingProvider } from '../admission/stop-emulation.js';
import { createRouter, responseContinuationTarget } from '@tokedex/core';
import { compiledAnthropicFallbackIntent, analyzeCompiledAnthropicFallbackRequest } from '@tokedex/codecs/anthropic';
import type { NamedFallbackObservationSession } from '../groups/named-fallback-observation.js';
import type { KeyAttempt } from '../credentials/health/index.js';
import { keyCoolingRefusal } from '../credentials/health/key-cooling-refusal.js';
import { nativeRequestPreservationCapability, markCandidateLocalRefusal, type CanonicalResponseRequest, type FidelityIssue } from '@tokedex/core/ir';
import { approvedCompiledRequestGuard, declaredProviderModel, createCompiledRoute, type CompiledAuthenticationResolver } from '../bindings/compiled-bindings.js';
import { requireProviderFileAccount } from '../files/provider-file-account.js';
import { requestedProviderFileUris } from '../files/provider-file-uris.js';
import { deploymentMessagesWire } from '../bindings/messages-wire.js';
import { CompiledProviderExcludedError, CompiledGroupError, CompiledModelUnavailableError, unsupportedRequestError } from '../groups/compiled-group-errors.js';
import type { CompiledEnginePorts } from '../host/engine-ports.js';
import type { CompiledExecutionContext } from '../host/execution-context.js';
import type { CompiledFailureClass } from '../contracts/failure-classes.js';
import { excludesProvider, assertProviderConfinement } from '../groups/provider-limits.js';
import { type EnabledCredentialCandidate, candidateAuthentication, firstSigningAuthentication } from '../credentials/credential-candidates.js';
import { REQUEST_CREDENTIALS, type CredentialContext } from '../credentials/call-context.js';
import { keyAffinity } from '../credentials/credential-pins.js';
import type { CompiledGroupMember, CompiledPublicGroup } from '../groups/approved-groups.js';
import { EFFORT_SELECTED_BY_ROUTER, EFFORT_NOT_SET_BY_ROUTER, carryRequestAdmission } from '../admission/request-admission-marks.js';
import { ADMITTED_DEGRADATIONS, REQUEST_DEGRADATION_SET, degradationSet, candidateDegradations, degradationRefusal } from '../admission/fidelity-decisions.js';
import { effortSelectedByRouterIssue, EFFORT_NOT_SET_BY_ROUTER_ISSUE } from '../admission/client-profiles.js';
import { keyScopedFailure, keyMoveFailure } from '../credentials/provider-failures.js';
import { memberProvider, fitPreferredMembers, type MemberEligibility } from '../admission/member-eligibility.js';
import { budgetExhausted, attemptLeft, chargeAttempt, type RequestAttemptBudget } from '../contracts/attempt-budget.js';
import { candidateProvider, countingProvider, budgetedProvider } from './key-walk.js';
import type { GroupDirectory } from '../loading/group-directory.js';
import type { KeySelection } from '../credentials/key-selection.js';
import { receiptMember } from '../contracts/receipts.js';
import { keyHealthIds, keyRouteHealth } from '../credentials/key-health.js';
import type { NamedFallbackPlan, ModelGroupScope } from '../groups/model-group-scope.js';
import { memberAdmits, honouringFirst, capabilityRefusal } from '../admission/member-request.js';
import { admittedDegradation } from '../admission/hosted-search.js';
import { memberFidelityAdmission } from '../admission/behaviour-admission.js';
import { memberRequest } from '../admission/slice-request.js';

type RouterPorts = Pick<CompiledEnginePorts, 'authentication' | 'documentFetch' | 'fetchImpl' | 'health' | 'keepRaw' | 'slotResolver'>;

/** The router core runs over one Group's members and their keys, and the Groups a failure moves to next. */
export class MemberRouter {
  readonly #directory: GroupDirectory;
  readonly #keys: KeySelection;
  readonly #eligibility: MemberEligibility;
  readonly #ports: RouterPorts;

  constructor(directory: GroupDirectory, keys: KeySelection, eligibility: MemberEligibility, ports: RouterPorts) {
    this.#directory = directory;
    this.#keys = keys;
    this.#eligibility = eligibility;
    this.#ports = ports;
  }

  router(
    group: CompiledPublicGroup,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    requestBudget: RequestAttemptBudget,
    groupBudget: RequestAttemptBudget,
    purpose: 'execute' | 'count' = 'execute',
    scope?: ModelGroupScope,
    namedFallbackPlan?: NamedFallbackPlan,
    namedSession?: NamedFallbackObservationSession,
    countMember?: CompiledGroupMember,
    followUp = false,
  ) {
    const fileUris = context.authorizeProviderFiles === undefined ? [] : requestedProviderFileUris(request);
    let fileAccount: Promise<string | undefined> | undefined;
    const credentials = (context as CredentialContext)[REQUEST_CREDENTIALS];
    const pin = credentials?.continuation;
    const pinnedDeploymentId = pin?.deploymentId ?? (context.requiredServingReceipt === undefined ? undefined : receiptMember(context.requiredServingReceipt).deploymentId);
    // Members honouring a requested schema, thinking budget or reasoning echo rank first, then the caller's order; everything after only filters.
    const capable = countMember === undefined ? honouringFirst(group, request, orderByProviders(this.#eligibility.capableMembers(group, request, pinnedDeploymentId), context.providerOrder, memberProvider)) : [countMember];
    if (capable.length === 0) {
      const refusal = capabilityRefusal(group, request, scope?.handle.publicModelId);
      if (refusal !== undefined) throw refusal;
      throw unsupportedRequestError(`Group ${group.group.groupId} has no member admitting the complete request`);
    }
    const eligible = capable.filter((member) => this.#keys.dispatchable(context, group.tenantId, member.binding.deployment));
    if (eligible.length === 0) {
      assertProviderConfinement(context, capable.map((member) => member.binding.deployment), request, this.#eligibility.pinAlternativesIn(group.tenantId, context, request, () => (
        scope === undefined && pinnedDeploymentId === undefined && countMember === undefined ? this.#eligibility.readyMemberRefusal(group, request, context, purpose) : undefined
      )));
      const refusal = pinnedDeploymentId === undefined ? this.#eligibility.unavailableInputRefusal(group, request, context, scope?.handle.publicModelId) : undefined;
      if (refusal !== undefined) throw refusal;
      const effortRefusal = pinnedDeploymentId === undefined ? this.#eligibility.reachableEffortRefusal(group, request, context) : undefined;
      if (effortRefusal !== undefined) throw effortRefusal;
      if (capable.some((member) => excludesProvider(context, member.binding.deployment))) throw new CompiledProviderExcludedError();
      const readyRefusal = scope === undefined && pinnedDeploymentId === undefined && countMember === undefined ? this.#eligibility.readyMemberRefusal(group, request, context, purpose) : undefined;
      if (readyRefusal !== undefined) throw readyRefusal;
      throw pinnedDeploymentId === undefined ? new CompiledModelUnavailableError(`Group ${group.group.groupId} has no credential-ready deployment with valid endpoint configuration`) : new CompiledGroupError('compiled continuation target deployment is unavailable', { kind: 'NotFound' });
    }
    // A deployment receipt without an admitted key pin cannot choose among a pool.
    if (pinnedDeploymentId !== undefined && pin?.credentialAffinity === undefined && eligible.some((member) => this.#keys.pooled(context, group.tenantId, member.binding.deployment))) {
      throw new CompiledGroupError('compiled continuation target deployment is unavailable', { kind: 'NotFound' });
    }
    // A continuation stays on its serving member, and a count names the first
    // authored one, whatever their keys' health.
    const health = this.#ports.health;
    // A pooled deployment whose every key the call tried in an earlier Group is
    // passed over: no provider call and no attempt.
    const open = eligible.filter((member) => this.#keys.keyLeft(context, group.tenantId, member.binding.deployment));
    // A fallback Group like this is passed over before it is entered; a ModelGroup's walk moves on from this refusal.
    if (open.length === 0) throw unsupportedRequestError(`Group ${group.group.groupId} has no provider key this request has not tried`);
    // A count and a continuation ignore key cooling. Key health is read only where a member's slot is pooled.
    const strategyMembers = purpose === 'count' ? open.slice(0, 1)
      : pinnedDeploymentId !== undefined || health === undefined || !open.some((member) => this.#keys.pooled(context, group.tenantId, member.binding.deployment))
        ? open : this.#keys.keyCoolingMembers(group, open, context, health);
    const fitted = fitPreferredMembers(request, strategyMembers, { purpose, pinnedDeploymentId, lookupReferences: context.lookupReferences });
    // A member the plan passed over for not offering the fallback is left
    // out; any other member outside the plan is refused.
    const members = namedFallbackPlan?.passedOver === undefined ? fitted : fitted.filter((member) => !namedFallbackPlan.passedOver!.has(member.binding));
    if (namedFallbackPlan !== undefined && (members.length === 0 || members.some((member) => !namedFallbackPlan.members.some((entry) => entry.primary === member.binding)))) throw unsupportedRequestError('native fallback dispatch is outside the admitted member set');
    // A request moves to the deployment's next key only on a failure about the
    // key, of a class this Group retries, while an attempt is left in both
    // budgets. The move spends that attempt: pools add none.
    const mayMoveKey = (error: unknown): boolean => {
      const failure = keyMoveFailure(error, request);
      return pin === undefined && keyScopedFailure(error) && failure !== undefined
        && group.group.routing.withinGroupRetryableFailureClasses.includes(failure)
        && context.signal?.aborted !== true
        && attemptLeft(requestBudget, groupBudget);
    };
    const routes = members.map((member) => {
        const enabled = this.#keys.keyOrder(context, group.tenantId, member.binding.deployment);
        const tracksAffinity = this.#keys.tracksCredentialAffinity(group.tenantId, member.binding.deployment);
        // The route starts on, and moves over, the keys the call has not signed with yet, in the call's order.
        const tried = this.#keys.triedKeys(context, group.tenantId, member.binding.deployment);
        // The keys this route has signed a provider request with.
        const signed = new Set<string>();
        const untried = (order: readonly EnabledCredentialCandidate[]): readonly EnabledCredentialCandidate[] =>
          order.filter((key) => tried?.has(key.candidateId) !== true).map((key) => ({
            ...key,
            authorizer: (operation) => {
              const authorize = key.authorizer(operation);
              return async (request, signing) => {
                try { context.onProviderKeyAttempt?.(); } catch { /* observation cannot change execution */ }
                tried?.add(key.candidateId);
                const headers = await authorize(request, signing);
                signed.add(key.candidateId);
                const identity = Object.freeze({
                  id: key.candidateId, slot: member.binding.deployment.credentialResolverRef.reference, origin: key.origin,
                });
                credentials?.signed.set(member.deploymentId, {
                  key: identity,
                  ...(tracksAffinity ? { credentialAffinity: await keyAffinity(member.binding.deployment, key) } : {}),
                });
                try { context.onProviderKeySigned?.(identity); } catch { /* observation cannot change execution */ }
                return headers;
              };
            },
          }));
        // An attempt reports an outcome only for a key that has signed: one that ends before that, whatever it
        // throws, says nothing of the key.
        const reportOf = (key: EnabledCredentialCandidate, report: KeyAttempt): KeyAttempt => (outcome) => report(signed.has(key.candidateId) ? outcome : undefined);
        const keys = enabled === undefined ? undefined : untried(enabled);
        const slice = memberSlice(group.group, member.binding.deployment);
        const memberOperation = member.binding.deployment.operations.find((operation) => operation.operationId === slice.operationId);
        const emulatesStop = memberOperation !== undefined && emulatesStopSequences(memberOperation);
        const compiledRoute = (authentication: CompiledAuthenticationResolver) => createCompiledRoute(member.binding, {
          operationId: slice.operationId,
          authentication: fileUris.length === 0 ? authentication : {
            ...authentication,
            resolve: (identity, operation, onCredentialSigned) => {
              const authorize = authentication.resolve(identity, operation, onCredentialSigned);
              return async (request, signing) => {
                const account = await (fileAccount ??= context.authorizeProviderFiles!(fileUris));
                return (account === undefined ? authorize : requireProviderFileAccount(authorize, account))(request, signing);
              };
            },
          },
          ...(context.onCredentialSigned === undefined ? {} : { onCredentialSigned: context.onCredentialSigned }),
          ...(this.#ports.slotResolver === undefined ? {} : { slotResolver: this.#ports.slotResolver }),
          ...(this.#ports.fetchImpl === undefined ? {} : { fetchImpl: this.#ports.fetchImpl }),
          ...(this.#ports.keepRaw === undefined ? {} : { keepRaw: this.#ports.keepRaw }),
          ...(this.#ports.documentFetch === undefined ? {} : { documentFetch: this.#ports.documentFetch }),
        });
        const routeFor = (authentication: CompiledAuthenticationResolver) => {
          const route = compiledRoute(authentication);
          return emulatesStop ? { ...route, provider: stopEmulatingProvider(route.provider) } : route;
        };
        // A count names the first key, as it names the first member, and takes no turn.
        const several = keys !== undefined && keys.length > 1 && purpose !== 'count';
        const rotating = several && this.#keys.requestCandidates(context, group.tenantId, member.binding.deployment)?.strategy === 'rotate';
        // Key health applies where the slot is pooled and the host tracks health.
        const keyHealth = tried === undefined || pin !== undefined ? undefined : health;
        const idsOf = (key: EnabledCredentialCandidate) => keyHealthIds(group.tenantId, member.binding.deployment, key);
        // What holds a key back before it is picked, read without claiming its trial.
        const heldBack = (key: EnabledCredentialCandidate): boolean => {
          const state = keyRouteHealth(keyHealth!.snapshot(), idsOf(key));
          return tried!.has(key.candidateId) || state.until !== undefined || state.held;
        };
        // The call takes its turn when it first signs for this deployment, so a deployment it never reaches loses none.
        let turn = rotating ? undefined : keys;
        const order = (): readonly EnabledCredentialCandidate[] => turn ??= untried(this.#keys.turnOrder(context, group.tenantId, member.binding.deployment, enabled!,
          keyHealth === undefined ? undefined : (key) => !heldBack(key)));
        // The next key in the call's order it has not signed with, that is not cooling, and whose trial no other
        // attempt holds. Passing a key over marks it neither tried nor picked.
        const picked = new Set<string>();
        const pick = (): { readonly key: EnabledCredentialCandidate; readonly report: KeyAttempt } | undefined => {
          const snapshot = keyHealth!.snapshot();
          for (const key of order()) {
            if (tried!.has(key.candidateId) || picked.has(key.candidateId)) continue;
            const ids = idsOf(key);
            const state = keyRouteHealth(snapshot, ids);
            if (state.until !== undefined) continue;
            const report = keyHealth!.attemptKey({ ...ids, claims: true });
            if (report === undefined) continue;
            picked.add(key.candidateId);
            return { key, report: reportOf(key, report) };
          }
          return undefined;
        };
        let first: ReturnType<typeof pick>;
        const tracked = keyHealth !== undefined && purpose !== 'count';
        const route = routeFor(keys === undefined ? this.#ports.authentication
          : tracked ? firstSigningAuthentication(() => first!.key)
            : rotating ? firstSigningAuthentication(() => order()[0]!) : candidateAuthentication(keys[0]!));
        const analyzeRequest = route.provider.analyzeRequest;
        const charge = (): void => chargeAttempt(requestBudget, groupBudget);
        const keyed = tracked
          ? candidateProvider(route.provider, () => ({
              report: first?.report,
              next: () => {
                const next = pick();
                if (next === undefined) return undefined;
                try {
                  return { provider: routeFor(candidateAuthentication(next.key)).provider, report: next.report };
                } catch (error) {
                  next.report();
                  throw error;
                }
              },
            }), mayMoveKey, charge, context.onProviderKeyRetry)
          : keyHealth !== undefined ? countingProvider(route.provider, () => {
              const report = keyHealth.attemptKey({ ...idsOf(keys![0]!), claims: false });
              return report === undefined ? undefined : reportOf(keys![0]!, report);
            })
            : !several ? route.provider
              : candidateProvider(route.provider, () => {
                  let key = 0;
                  return { report: undefined, next: () => (key += 1) < keys.length ? { provider: routeFor(candidateAuthentication(order()[key]!)).provider, report: undefined } : undefined };
                }, mayMoveKey, charge, context.onProviderKeyRetry);
        // The pick is made as the attempt is reserved. With no key left the deployment refuses the request before it
        // is sent, and core then moves on from it only where an earlier deployment of this Group has failed; on a
        // retry in place, only where failover moves on from the failure the retry followed.
        const pickKey = !tracked ? undefined : (): (() => void) => {
          first = pick();
          if (first === undefined) throw markCandidateLocalRefusal(keyCoolingRefusal(group.group.publicModelId, `Group ${group.group.groupId}`));
          const { report } = first;
          return () => report();
        };
        const deploymentRoute = {
          ...route,
          provider: budgetedProvider({ ...keyed, analyzeRequest: (input, policy) => {
            if (purpose === 'count') carryRequestAdmission(request, input);
            if (analyzeRequest === undefined) throw new CompiledGroupError('compiled provider requires an analyzer');
            approvedCompiledRequestGuard(member.binding, slice.operationId)(input);
            if (!memberAdmits(group, member, input)) return {
              policy: policy ?? 'strict', fidelity: 'unsupported', issues: [{ path: '$', feature: 'compiled member request behavior', fidelity: 'unsupported', reason: 'selected member does not admit the complete materialized request' }], degradations: [], features: new Set(),
            };
            const analysis = analyzeRequest.call(route.provider, input, policy);
            const refused = (issues: readonly FidelityIssue[]) => ({ policy: policy ?? 'strict', fidelity: 'unsupported' as const, issues, degradations: [], features: new Set<never>() });
            const losses = purpose === 'execute' && analysis.fidelity !== 'unsupported' ? candidateDegradations(input, analysis.degradations) : [];
            // A member that may not lose this is passed over: refused at admission, it would keep the request from a
            // member that takes it, or replace the failure that led here.
            if (policy === 'best_effort' && memberOperation !== undefined) {
              const own = memberFidelityAdmission(memberOperation.fidelityAdmission, group.group.projectionContract.fidelityCeiling);
              const unadmitted = losses.filter((loss) => !admittedDegradation(own, loss));
              if (unadmitted.length > 0) return refused(degradationRefusal(unadmitted).issues);
            }
            const reported = purpose === 'execute' && scope === undefined ? REQUEST_DEGRADATION_SET.get(request) : undefined;
            if (reported !== undefined && analysis.fidelity !== 'unsupported' && [...degradationSet(losses)].some((loss) => !reported.has(loss))) {
              return refused([{ path: '$', feature: 'compiled member fidelity report', fidelity: 'unsupported', reason: 'this member would lose something the request\'s first attempt did not' }]);
            }
            const selected = EFFORT_SELECTED_BY_ROUTER.get(input);
            if (selected !== undefined) return { ...analysis, issues: [...analysis.issues, effortSelectedByRouterIssue(selected)] };
            return EFFORT_NOT_SET_BY_ROUTER.has(input) ? { ...analysis, issues: [...analysis.issues, EFFORT_NOT_SET_BY_ROUTER_ISSUE] } : analysis;
          } }, requestBudget, groupBudget, {
            clientDialectId: group.group.clientDialectId,
          requestContractId: group.group.projectionContract.requestContractId,
          }, route.model, nativeRequestPreservationCapability(memberRequest(group, member, request)), () => {
            (scope ?? requestBudget).lastDeclaredApi = declaredProviderModel(member.binding) ? slice.providerDialectId : undefined;
            if (scope !== undefined) scope.lastDeployment = member.binding.deployment;
          }, (input) => {
            const admitted = ADMITTED_DEGRADATIONS.get(input) ?? (purpose === 'count' ? ADMITTED_DEGRADATIONS.get(request) : undefined) ?? [];
            if (!memberAdmits(group, member, input, admitted)) throw markCandidateLocalRefusal(unsupportedRequestError('selected member no longer admits the complete request'));
            if (namedFallbackPlan === undefined) return;
            if (nativeRequestPreservationCapability(input) !== namedFallbackPlan.capability) throw unsupportedRequestError('native fallback admission capability changed before dispatch');
            const current = compiledAnthropicFallbackIntent(input, namedFallbackPlan.association);
            if (current?.kind !== namedFallbackPlan.kind || current.kind === 'named' && current.targets.length !== namedFallbackPlan.targets.length) throw unsupportedRequestError('native fallback admitted intent changed before dispatch');
            const primary = member.binding.deployment;
            const planned = namedFallbackPlan.members.find((entry) => entry.primary === member.binding);
            for (const [index, binding] of (planned?.targets ?? []).entries()) {
              const targetGroup = namedFallbackPlan.targetGroups.get(binding);
              if (targetGroup === undefined) throw unsupportedRequestError('native fallback target approval is missing');
              const effective = analyzeCompiledAnthropicFallbackRequest(input, namedFallbackPlan.association, index, {
                model: primary.upstreamModelId,
                ...(primary.limits.maxOutputTokens === undefined ? {} : { ceiling: primary.limits.maxOutputTokens }),
                messagesWire: deploymentMessagesWire(primary),
              });
              approvedCompiledRequestGuard(binding, memberSlice(targetGroup.group, binding.deployment).operationId)(effective);
            }
          }, namedSession === undefined ? undefined : { session: namedSession, binding: member.binding },
          purpose === 'count' ? undefined : this.#eligibility.documentPreparation(group, member), pickKey,
          context.searchReplay !== undefined && memberOperation?.providerDialectId === 'anthropic.messages'
            && request.tools?.some((tool) => tool.type === 'web_search')
            ? () => context.searchReplay!(member.deploymentId) : undefined),
          // Trusted execution uses this opaque id for the serving receipt;
          // it is not public routing authority.
          deploymentId: member.deploymentId,
        };
        namedSession?.register(member.binding, responseContinuationTarget(deploymentRoute));
        return deploymentRoute;
      });
    // A follow-up turn may call a deployment more than once: `CallOptions`
    // decides each retry. A provider running its own fallback chain is not
    // retried in place, and nothing else is.
    const tracksAffinity = members.some((member) => this.#keys.tracksCredentialAffinity(group.tenantId, member.binding.deployment));
    const followUpRetry = followUp && purpose === 'execute' && namedFallbackPlan === undefined && !tracksAffinity ? group.group.routingStrategy.followUpRetry : undefined;
    return createRouter({
      routes,
      retries: { maxAttempts: followUpRetry?.attemptsPerDeployment ?? 1 },
    });
  }

  /**
   * The Groups a failure may move to, in rule order. Each is checked only as
   * the walk reaches it, after the ones before it failed. A spent budget ends
   * the walk before the next Group, so the last real failure surfaces.
   */
  *#fallbacks(
    current: CompiledPublicGroup,
    failure: CompiledFailureClass | undefined,
    pinned: boolean,
    budget: RequestAttemptBudget,
  ): Generator<CompiledPublicGroup, void, void> {
    if (pinned || failure === undefined) return;
    const rule = current.group.routing.fallbackRules.find((candidate) => candidate.failureClassId === failure);
    for (const groupId of rule?.fallbackGroupIds ?? []) {
      if (budgetExhausted(budget)) return;
      const fallback = this.#directory.group(groupId);
      if (fallback === undefined || !fallback.group.enabled) throw new CompiledGroupError(`fallback Group ${groupId} is unavailable`);
      yield fallback;
    }
  }

  /**
   * The fallback Groups the walk enters after `current` failed, each decided
   * as the walk reaches it. A Group this call can dispatch none of (excluded
   * or unready) is passed over. A Group it could dispatch to, but whose every
   * pooled key it has already signed with, is passed over at no attempt and
   * stands as failed the way `current` did: its own rule for that failure
   * names the Groups walked in its place. `visiting` holds it meanwhile, as it
   * holds a Group that was entered.
   */
  *fallbackWalk(
    current: CompiledPublicGroup,
    failure: CompiledFailureClass | undefined,
    pinned: boolean,
    budget: RequestAttemptBudget,
    request: CanonicalResponseRequest,
    context: CompiledExecutionContext,
    visiting: Set<string>,
  ): Generator<CompiledPublicGroup, void, void> {
    for (const fallback of this.#fallbacks(current, failure, pinned, budget)) {
      // Decided member by member, stopping at the first the call can use: a host is asked about no member past it.
      let reachable = false;
      let open = false;
      for (const member of this.#eligibility.capableMembers(fallback, request)) {
        if (!this.#keys.dispatchable(context, fallback.tenantId, member.binding.deployment)) continue;
        reachable = true;
        open = this.#keys.keyLeft(context, fallback.tenantId, member.binding.deployment);
        if (open) break;
      }
      if (!reachable) continue;
      if (open) {
        yield fallback;
        continue;
      }
      if (visiting.has(fallback.group.groupId)) throw new CompiledGroupError('fallback cycle reached at execution');
      visiting.add(fallback.group.groupId);
      try {
        yield* this.fallbackWalk(fallback, failure, pinned, budget, request, context, visiting);
      } finally {
        visiting.delete(fallback.group.groupId);
      }
    }
  }
}
