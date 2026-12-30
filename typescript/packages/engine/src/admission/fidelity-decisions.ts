import { canonicalJson, type JsonValue } from '@tokedex/provider-configuration/strategy';
import { ConfigurationError, FidelityAdmissionVeto } from '@tokedex/core';
import { FidelityError, type CanonicalResponseRequest, type FidelityDecision, type FidelityDegradation, type ModelInvocationResult, type ModelStreamEvent, type CanonicalResponse } from '@tokedex/core/ir';
import { unsupportedRequestError } from '../groups/compiled-group-errors.js';
import type { CompiledExecutionContext } from '../host/execution-context.js';
import type { CompiledPublicGroup } from '../groups/approved-groups.js';
import { PROJECTION_DEGRADATIONS } from './request-admission-marks.js';
import { admittedDegradation } from './hosted-search.js';
import type { CompiledGroupOperation } from '@tokedex/provider-configuration';

export const ADMITTED_DEGRADATIONS = new WeakMap<object, readonly FidelityDegradation[]>();

// What a Group request's first admitted attempt lost. A retry or fallback goes
// only to a member that loses nothing else.
export const REQUEST_DEGRADATION_SET = new WeakMap<object, ReadonlySet<string>>();

// Hints one API carries and another has no field for: losing one never keeps a fallback away.
const HINT_LOSSES: ReadonlySet<string> = new Set([
  'cache_control_omitted',
  'context_management_noop',
  'conversation_detail_omitted',
  'image_detail_omitted',
  'message_name_omitted',
  'metadata_omitted',
  'prompt_cache_hint_omitted',
  'prompt_cache_options_omitted',
  'public_beta_omitted',
  'reasoning_control_omitted',
  'reasoning_display_noop',
  'reasoning_display_omitted',
  'request_metadata_omitted',
  'tool_deferral_omitted',
  'unknown_field_omitted',
]);

// How part of a conversation reaches a member that has no place for it: an earlier search or tool call as text, a later
// instruction in the user's turn. The words still arrive, so that never keeps a fallback away. At `$.tools` the same
// codes are about a tool this turn asks for. Reasoning isn't here: while a member that can read it is only busy, the
// turn waits for that member.
const CONVERSATION_LOSSES: ReadonlySet<string> = new Set([
  'custom_tool_as_string_function',
  'hosted_web_search_translated',
  'non_leading_instruction_hoisted',
  'tool_namespace_flattened',
]);
const CONVERSATION_PATH = /^\$\.(?:input|instructions)(?:$|\[)/u;

// Each API has its own code for one loss, so only the code's last segment is
// compared. A setting left out and one sent but ignored are the same loss: the
// host runs at its own default.
export function degradationSet(degradations: readonly FidelityDegradation[]): ReadonlySet<string> {
  const losses = new Set<string>();
  for (const { code, path, action } of degradations) {
    const name = code.slice(code.lastIndexOf('.') + 1);
    if (HINT_LOSSES.has(name) || (CONVERSATION_LOSSES.has(name) && CONVERSATION_PATH.test(path))) continue;
    losses.add(`${path}\0${action === 'provider_default' || action === 'forward_unhonoured' ? 'unhonoured' : name}`);
  }
  return losses;
}

export function candidateDegradations(request: CanonicalResponseRequest, degradations: readonly FidelityDegradation[]): readonly FidelityDegradation[] {
  return [...(PROJECTION_DEGRADATIONS.get(request) ?? []), ...degradations].filter((entry, index, all) => (
    all.findIndex((candidate) => candidate.code === entry.code && candidate.path === entry.path) === index
  ));
}

// A degradation the caller's policy or the Group does not admit is refused,
// naming each lost path and the degradation that would have lost it.
export function degradationRefusal(degradations: readonly FidelityDegradation[]): FidelityError {
  return new FidelityError(
    degradations.map(({ code, path, feature, reason }) => ({ code, path, feature, reason, fidelity: 'unsupported' as const })),
    'request',
  );
}

// The mode is the Group's; the degradations are judged by whichever admission
// serves them: the serving member's own, or the Group's union before one is chosen.
export function assertFidelity(group: CompiledPublicGroup, decision: FidelityDecision, serving?: FidelityAdmission): void {
  const admissions = group.group.operations.map((slice) => slice.fidelityAdmission);
  if (!admissions.some((admission) => admission.requestModes.includes(decision.policy))) {
    throw unsupportedRequestError(`Group ${group.group.groupId} received an unadmitted fidelity policy`);
  }
  if (decision.policy === 'strict' && decision.degradations.length !== 0) throw degradationRefusal(decision.degradations);
  const unadmitted = decision.degradations.filter((degradation) => !(serving === undefined ? admissions : [serving]).some((admission) => admittedDegradation(admission, degradation)));
  if (unadmitted.length > 0) throw degradationRefusal(unadmitted);
}

/**
 * The caller's admission is its answer for the whole call, not a failure
 * another candidate could serve. Core already rethrows an admission error
 * unchanged rather than failing over; the marker also keeps Group fallback and
 * the ModelGroup walk from classifying a provider-shaped veto as one, and each
 * public entry unwraps it.
 */
export async function callerAdmitted(
  group: CompiledPublicGroup,
  decision: FidelityDecision,
  admit: NonNullable<CompiledExecutionContext['admitFidelity']>,
  approved: FidelityDecision,
): Promise<FidelityDecision> {
  // The caller gets its own copy, so editing it cannot change the decision a
  // returned one is checked against, or the one dispatched when it returns nothing.
  const offered = structuredClone(decision);
  try {
    const returned = await admit(offered);
    if (returned === undefined || returned === null) return decision;
    const admitted = returnedDecision(decision, returned);
    // returnedDecision already checked the exact disclosures. Recheck the grants under the returned policy.
    assertFidelity(group, { ...approved, policy: admitted.policy });
    return admitted;
  } catch (error) {
    throw new FidelityAdmissionVeto(error);
  }
}

// A returned decision may only raise the policy; what is lost stays as
// admitted. Losses compare as values, so a restated decision may order its
// members differently.
function returnedDecision(selected: FidelityDecision, returned: FidelityDecision): FidelityDecision {
  const losses = (decision: FidelityDecision): string | undefined => {
    try {
      const { providerProfileId, fidelity, degradations, issues } = decision;
      return canonicalJson(JSON.parse(JSON.stringify({ providerProfileId, fidelity, degradations, issues: issues ?? [] })) as JsonValue);
    } catch {
      return undefined;
    }
  };
  const policy = typeof returned === 'object' ? returned.policy : undefined;
  const expected = losses(selected);
  if ((policy !== selected.policy && policy !== 'strict') || expected === undefined || losses(returned) !== expected) {
    throw new ConfigurationError({
      kind: 'Configuration',
      subkind: 'InvalidConfig',
      message: 'admitFidelity may accept the fidelity decision or raise its policy to strict, but returned a different decision',
    });
  }
  return policy === selected.policy ? selected : { ...selected, policy: 'strict' };
}

/** A call's own error once it leaves the Engine: a caller's veto, as the caller raised it. */
function callerError(error: unknown): unknown {
  return error instanceof FidelityAdmissionVeto ? error.vetoed : error;
}

export async function callerErrors<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    throw callerError(error);
  }
}

export async function* callerStreamErrors<T>(events: AsyncGenerator<T, void, void>): AsyncGenerator<T, void, void> {
  try {
    yield* events;
  } catch (error) {
    throw callerError(error);
  }
}

export function decisionWithProjectionDrops(
  request: CanonicalResponseRequest,
  decision: FidelityDecision,
): FidelityDecision {
  const declared = PROJECTION_DEGRADATIONS.get(request);
  if (declared === undefined || declared.length === 0) return decision;
  const merged = [...declared, ...decision.degradations].filter((entry, index, all) => (
    all.findIndex((candidate) => candidate.code === entry.code && candidate.path === entry.path) === index
  ));
  return { ...decision, fidelity: 'lossy_transform', degradations: merged };
}

/**
 * A public projection owns its terminal vocabulary. On a cross-dialect Group,
 * native termination tokens are not public provenance and must not be handed
 * to the public codec. The sealed projection/member tuple, rather than a
 * provider name, is the authority for this projection.
 */
export function projectPublicTermination<Value extends ModelInvocationResult | ModelStreamEvent>(
  root: CompiledPublicGroup,
  servingDialectId: string | undefined,
  value: Value,
): Value {
  if (servingDialectId === root.group.projectionContract.clientDialectId) return value;
  if ('responses' in value) return { ...value, responses: value.responses.map(withoutNativeReason) };
  if (value.event.type === 'response.completed' || value.event.type === 'response.incomplete') {
    return { ...value, event: { ...value.event, response: withoutNativeReason(value.event.response) } };
  }
  return value;
}

export function withoutNativeReason(response: CanonicalResponse): CanonicalResponse {
  if (response.termination?.nativeReason === undefined) return response;
  const { nativeReason: _nativeReason, ...termination } = response.termination;
  return { ...response, termination };
}

export type CompiledDegradationDecision = CompiledGroupOperation['fidelityAdmission']['degradationDecisions'][number];

export type FidelityAdmission = CompiledGroupOperation['fidelityAdmission'];
