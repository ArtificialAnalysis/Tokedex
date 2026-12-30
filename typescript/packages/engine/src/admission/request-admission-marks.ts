import { carrySearches } from '../continuation/search-replay.js';
import type { ReasoningEffort } from '@tokedex/core';
import type { reasoningSettings } from './reasoning-report.js';
import type { CanonicalResponseRequest, FidelityDegradation } from '@tokedex/core/ir';
import type { CompiledPublicGroup } from '../groups/approved-groups.js';
import type { SliceView } from './slice-view.js';

/** Requests carrying the effort their ModelGroup ranking chose, in place of the request's own or its absence. */
export const EFFORT_SELECTED_BY_ROUTER = new WeakMap<object, ReasoningEffort>();

/** Requests a ModelGroup ranked at a score whose reasoning effort the router left to the request or the provider. */
export const EFFORT_NOT_SET_BY_ROUTER = new WeakSet<object>();

// Maps a request given its Group's default summary to the request admission judged.
export const DEFAULT_SUMMARY_BASE = new WeakMap<CanonicalResponseRequest, CanonicalResponseRequest>();

// Projection-declared drops are keyed by the exact prepared request object so
// they cannot outlive it or be attached to a request the projection never saw.
export const PROJECTION_DEGRADATIONS = new WeakMap<object, readonly FidelityDegradation[]>();

export const REQUEST_PROJECTION_OMISSIONS = new WeakMap<object, readonly FidelityDegradation[]>();

// Only owned request copies carry origin. A later drop must not turn a client
// control into omission, and reusing the caller's object starts a fresh call.
export const REQUESTED_REASONING = new WeakMap<object, ReturnType<typeof reasoningSettings>>();

export const REASONING_CONTROL_ORIGIN = new WeakMap<object, 'client' | 'group-default'>();

/** The view of a slice a request was prepared for and the request it was prepared from, where its Group's members may need another. */
export const SLICE_SOURCES = new WeakMap<object, {
  readonly group: CompiledPublicGroup;
  readonly view: SliceView;
  readonly needs: ReadonlySet<string>;
  readonly request: CanonicalResponseRequest;
  /** By view. Kept, so a member's preserved request has one capability from admission to dispatch. */
  readonly prepared: Map<string, CanonicalResponseRequest>;
}>();

// Custody restores history into a new request object, which is still the
// request the projection prepared.
export function carryRequestAdmission(from: CanonicalResponseRequest, to: CanonicalResponseRequest): CanonicalResponseRequest {
  carrySearches(from, to);
  const declared = PROJECTION_DEGRADATIONS.get(from);
  if (declared !== undefined && from !== to) PROJECTION_DEGRADATIONS.set(to, declared);
  const projectionOmissions = REQUEST_PROJECTION_OMISSIONS.get(from);
  if (projectionOmissions !== undefined && from !== to) REQUEST_PROJECTION_OMISSIONS.set(to, projectionOmissions);
  const source = SLICE_SOURCES.get(from);
  if (source !== undefined && from !== to) SLICE_SOURCES.set(to, source);
  const requested = REQUESTED_REASONING.get(from);
  if (requested !== undefined && from !== to) REQUESTED_REASONING.set(to, requested);
  const origin = REASONING_CONTROL_ORIGIN.get(from);
  if (origin !== undefined && from !== to) REASONING_CONTROL_ORIGIN.set(to, origin);
  if (EFFORT_NOT_SET_BY_ROUTER.has(from)) EFFORT_NOT_SET_BY_ROUTER.add(to);
  const selected = EFFORT_SELECTED_BY_ROUTER.get(from);
  if (selected !== undefined && from !== to) EFFORT_SELECTED_BY_ROUTER.set(to, selected);
  // A copy keeping the Group's default summary, such as Core's per-route request, is still judged without it.
  const summaryBase = DEFAULT_SUMMARY_BASE.get(from);
  if (summaryBase !== undefined && from !== to && to.reasoning?.summary === from.reasoning?.summary) DEFAULT_SUMMARY_BASE.set(to, summaryBase);
  return to;
}
