import type { PublicStreamRecord } from '@tokedex/codecs/internal/public-wire';
import { ProviderError, type ProviderClient, type ResponseContinuationAttempt, type ResponseContinuationSession } from '@tokedex/core';
import {
  canonicalJson, FidelityError, isCandidateModelStreamEvent, normalizeProviderUsage, ProviderUsageAccumulator,
  openContinuationFromOutputItem, openContinuationFromResponse, openContinuationFromResult,
  type CanonicalResponse, type JsonObject, type ModelInvocationResult, type ModelStreamEvent, type OpenContinuation, type ProviderContinuationTarget, type ProviderProfile, type Usage,
} from '@tokedex/core/ir';
import { CheckedAnthropicNativeProjection, readAnthropicFallbackMessageObservation, readAnthropicFallbackStreamObservation, type AnthropicFallbackObservation } from '@tokedex/codecs/anthropic';
import type { CompiledAdapterBinding } from './compiled-bindings.js';

export function isNativeFallbackModelIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && new TextEncoder().encode(value).byteLength <= 8 * 1024;
}

export interface NativeFallbackMemberPlan { readonly primary: CompiledAdapterBinding; readonly targets: readonly CompiledAdapterBinding[]; readonly kind?: 'named' | 'default' | 'credit' }
type MemberPlan = NativeFallbackMemberPlan;
interface Evidence { readonly attempt: object; readonly servingModel: string; readonly observations: readonly AnthropicFallbackObservation[] }
/** Only a trusted request-scoped native projector can qualify delegated output. */
interface ProjectionAdmission { readonly admit: (value: CanonicalResponse | ModelStreamEvent, evidence: Evidence) => void }

export interface NamedFallbackTerminalObservation {
  readonly member: MemberPlan;
  readonly dispatchTarget: ProviderContinuationTarget;
  readonly serving: CompiledAdapterBinding | undefined;
  readonly servingModel: string;
  readonly blocks: readonly JsonObject[];
  readonly response: CanonicalResponse;
}
/** Composed only from the admitted Engine plan, never from response metadata. */
export interface NamedFallbackNativeCustody {
  readonly dispatchTarget: ProviderContinuationTarget | undefined;
  readonly commit: (observation: NamedFallbackTerminalObservation) => Promise<void>;
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalJson(left)) === JSON.stringify(canonicalJson(right));
}
function beta(usage: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(usage).filter(([key]) => key === 'iterations' || key === 'fallback_credit')) as JsonObject;
}
function counts(usage: JsonObject) {
  const count = (key: string) => typeof usage[key] === 'number' ? usage[key] as number : undefined;
  const details = usage['output_tokens_details'];
  return { inputTokens: count('input_tokens'), outputTokens: count('output_tokens'), cachedTokens: count('cache_read_input_tokens'), cacheWriteTokens: count('cache_creation_input_tokens'), reasoningTokens: details !== null && typeof details === 'object' && !Array.isArray(details) && typeof (details as JsonObject)['thinking_tokens'] === 'number' ? (details as JsonObject)['thinking_tokens'] as number : undefined };
}

/** Private selected-attempt evidence. Canonical IDs and extensions never mint it. */
export class NamedFallbackObservationSession implements ResponseContinuationSession {
  readonly #responses = new WeakMap<CanonicalResponse, Evidence>();
  readonly #events = new WeakMap<object, Evidence>();
  readonly #bufferedViews = new WeakMap<CanonicalResponse, { readonly response: CanonicalResponse; readonly wire: JsonObject; readonly terminal: NamedFallbackTerminalObservation }>();
  readonly #incompleteEvents = new WeakMap<object, NamedFallbackTerminalObservation>();
  #finalView: ModelInvocationResult | undefined;
  #finalWire: JsonObject | undefined;
  #finalObservation: NamedFallbackTerminalObservation | undefined;
  #active: AttemptObservation | undefined;
  #ready: AttemptObservation | undefined;
  readonly #dispatch = new Map<CompiledAdapterBinding, ProviderContinuationTarget>();
  constructor(
    readonly members: readonly MemberPlan[],
    readonly maximumBytes: number,
    readonly projectionAdmission?: ProjectionAdmission,
    readonly nativeCustody?: NamedFallbackNativeCustody,
  ) {}

  resolveDispatchTarget(): ProviderContinuationTarget | undefined {
    return this.nativeCustody?.dispatchTarget === undefined ? undefined : structuredClone(this.nativeCustody.dispatchTarget);
  }

  register(binding: CompiledAdapterBinding, target: ProviderContinuationTarget): void {
    if (!this.members.some((member) => member.primary === binding) || this.#dispatch.has(binding)) throw this.invalid(target.model);
    this.#dispatch.set(binding, structuredClone(target));
  }

  beginAttempt(target: ProviderContinuationTarget): ResponseContinuationAttempt {
    const members = this.members.filter((member) => { const registered = this.#dispatch.get(member.primary); return registered !== undefined && same(registered, target); });
    if (members.length !== 1 || this.#active !== undefined) throw this.invalid(target.model);
    const active = new AttemptObservation(members[0]!, this.maximumBytes, this.nativeCustody === undefined ? undefined : new CheckedAnthropicNativeProjection(this.maximumBytes));
    this.#active = active;
    const requireActive = () => { if (this.#active !== active) throw this.invalid(target.model); };
    const requireResponse = (response: CanonicalResponse) => {
      requireActive();
      const evidence = this.#responses.get(response);
      if (evidence === undefined || evidence.attempt !== active) throw this.invalid(target.model);
      this.#admitProjection(response, evidence, active);
    };
    return {
      validateResult: (result) => {
        for (const response of result.responses) requireResponse(response);
        if (active.nativeProjection !== undefined && !active.streaming && result.responses.length === 1) {
          const response = result.responses[0]!;
          this.#bufferedViews.set(response, { response: structuredClone(response), wire: active.nativeProjection.encodeObject(result, active.servingModel), terminal: this.#terminalObservation(active, response) });
        }
      },
      validateEvent: (packet) => {
        requireActive();
        if (!isCandidateModelStreamEvent(packet)) throw this.invalid(target.model);
        const evidence = this.#events.get(packet.event);
        if (evidence === undefined || evidence.attempt !== active) throw this.invalid(target.model);
        this.#admitProjection(packet, evidence, active);
        if (active.nativeProjection !== undefined && packet.event.type === 'response.incomplete') this.#incompleteEvents.set(packet.event, this.#terminalObservation(active, packet.event.response));
      },
      stage: (open, _path, original) => {
        requireActive();
        // Core detached the neutral state. Bind only the original observed
        // inner response/event, and verify the detachment before retaining it.
        const expected = 'responses' in original
          ? (original.responses.forEach(requireResponse), openContinuationFromResult(original, target.provider))
          : isCandidateModelStreamEvent(original) && this.#events.get(original.event)?.attempt === active
            ? original.event.type === 'response.output_item.done'
              ? openContinuationFromOutputItem(original.event.item)
              : 'response' in original.event ? openContinuationFromResponse(original.event.response, target.provider) : undefined
            : undefined;
        if (expected === undefined || !same(open, expected)) throw this.invalid(target.model);
        active.stage(open);
      },
      complete: (result) => {
        for (const response of result.responses) requireResponse(response);
        if (!active.finished || result.responses.some((response) => response.status !== 'completed')) throw this.invalid(target.model);
        if (this.nativeCustody === undefined) active.clear();
        else { active.result = structuredClone(result); this.#ready = active; }
        this.#active = undefined;
      },
      discard: () => {
        active.clear();
        this.#active = undefined;
        if (this.#ready === active) this.#ready = undefined;
      },
    };
  }

  invalid(model: string): ProviderError {
    return new ProviderError({ kind: 'Provider', subkind: 'ServerError', provider: 'anthropic', model, message: 'provider returned invalid named fallback evidence', invalidResponse: true });
  }
  #attempt(binding: CompiledAdapterBinding): AttemptObservation {
    const active = this.#active;
    if (active === undefined || active.member.primary !== binding) throw this.invalid(binding.deployment.upstreamModelId);
    return active;
  }
  capture(binding: CompiledAdapterBinding, provider: ProviderClient, raw: unknown, stream: boolean, audit?: (raw: unknown) => void): void {
    const active = this.#attempt(binding);
    const read = stream ? readAnthropicFallbackStreamObservation : readAnthropicFallbackMessageObservation;
    let snapshot: AnthropicFallbackObservation | undefined;
    let native: JsonObject | undefined;
    try { snapshot = read(raw); native = active.nativeProjection?.snapshot(raw, stream); } catch { throw this.invalid(binding.deployment.upstreamModelId); }
    // Auditing has its own existing failure semantics; it is not wire validation.
    audit?.(raw);
    try {
      const after = read(raw);
      if (snapshot === undefined ? after !== undefined : after === undefined || !same(snapshot, after)) throw new TypeError('selected evidence changed during capture');
      if (snapshot !== undefined) active.capture(snapshot, provider.profile!);
      const nativeAfter = active.nativeProjection?.snapshot(raw, stream);
      if (native === undefined ? nativeAfter !== undefined : nativeAfter === undefined || !same(native, nativeAfter)) throw new TypeError('native projection changed during capture');
      if (native !== undefined) active.nativeProjection!.capture(native, stream);
    } catch { throw this.invalid(binding.deployment.upstreamModelId); }
  }
  bindResult(binding: CompiledAdapterBinding, result: ModelInvocationResult): void {
    const active = this.#attempt(binding);
    try {
      if (result.responses.length !== 1) throw new TypeError('native candidate count');
      const response = result.responses[0]!;
      active.checkResponse(response, false);
      this.#responses.set(response, active.evidence(true));
    } catch { throw this.invalid(binding.deployment.upstreamModelId); }
  }
  bindEvent(binding: CompiledAdapterBinding, packet: ModelStreamEvent): void {
    const active = this.#attempt(binding);
    try {
      if (!isCandidateModelStreamEvent(packet)) throw new TypeError('native invocation terminal is unqualified');
      const event = packet.event;
      if (event.type === 'response.created') active.checkResponse(event.response, true);
      if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
        if (event.item.type === 'opaque' && event.item.nativeType === 'fallback') active.checkBoundary(event.outputIndex, event.item.data);
      }
      if (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') {
        active.checkResponse(event.response, false);
        this.#responses.set(event.response, active.evidence(true));
      }
      this.#events.set(event, active.evidence());
      active.consumePending();
    } catch { throw this.invalid(binding.deployment.upstreamModelId); }
  }
  #admitProjection(value: CanonicalResponse | ModelStreamEvent, evidence: Evidence, active: AttemptObservation): void {
    if (active.nativeProjection !== undefined) { active.nativeProjection.assertSupported(); return; }
    if (evidence.servingModel === active.member.primary.deployment.upstreamModelId && !evidence.observations.some((entry) => entry.kind === 'boundary' || entry.kind === 'message' && entry.boundaries.length > 0)) return;
    if (this.projectionAdmission === undefined) throw new FidelityError([{ path: '$.output', feature: 'request-bound native fallback projection', fidelity: 'unsupported', reason: 'delegated output requires checked request-scoped native projection admission' }], 'response');
    this.projectionAdmission.admit(value, evidence);
  }

  projectEvent(packet: ModelStreamEvent): readonly PublicStreamRecord[] {
    if (!isCandidateModelStreamEvent(packet)) throw this.invalid('');
    const evidence = this.#events.get(packet.event);
    const active = this.#active;
    if (active === undefined || evidence?.attempt !== active || active.nativeProjection === undefined) throw this.invalid('');
    return active.nativeProjection.drainEvents('response' in packet.event ? packet.event.response.id : undefined);
  }
  async finalizeNativeResponseObject(value: ModelInvocationResult): Promise<JsonObject> {
    const active = this.#ready;
    if (active === undefined && this.#finalView !== undefined && this.#finalWire !== undefined && same(value, this.#finalView)) {
      const wire = this.#finalWire;
      const observation = this.#finalObservation;
      this.#finalView = undefined; this.#finalWire = undefined; this.#finalObservation = undefined;
      if (observation === undefined || this.nativeCustody === undefined) throw this.invalid('');
      await this.nativeCustody.commit(observation);
      return wire;
    }
    if (active?.nativeProjection === undefined || active.result === undefined || !same(value, active.result)) throw new FidelityError([{ path: '$.responses', feature: 'native final view differs from observed terminal result', fidelity: 'unsupported' }], 'response');
    const encoded = active.nativeProjection.encodeObject(value, active.servingModel);
    await this.#commit(active);
    return encoded;
  }
  async finalizeNativeResponse(value: ModelInvocationResult): Promise<string> {
    return JSON.stringify(await this.finalizeNativeResponseObject(value));
  }
  bindExecutionResult(result: ModelInvocationResult): void {
    const active = this.#ready;
    if (active === undefined) {
      const response = result.responses[0];
      const view = response === undefined ? undefined : this.#bufferedViews.get(response);
      if (result.responses.length !== 1 || response?.status !== 'incomplete' || view === undefined || !same(view.response, response)) throw this.invalid('');
      this.#finalView = structuredClone(result); this.#finalWire = view.wire; this.#finalObservation = view.terminal;
      return;
    }
    if (active?.result === undefined || result.responses.some((response) => this.#responses.get(response)?.attempt !== active)
      || !same(result.responses, active.result.responses) || !same(result.coordinates, active.result.coordinates)) throw this.invalid('');
    // Core may add its admitted fidelity decision to the outer result. Transfer
    // only here, after verifying the original inner response associations.
    active.result = structuredClone(result);
  }
  async commitStream(terminal: ModelStreamEvent): Promise<void> {
    const active = this.#ready;
    if (active === undefined) {
      if (!isCandidateModelStreamEvent(terminal) || terminal.event.type !== 'response.incomplete') throw this.invalid('');
      const observation = this.#incompleteEvents.get(terminal.event);
      if (observation === undefined || !same(observation.response, terminal.event.response) || this.nativeCustody === undefined) throw this.invalid('');
      this.#incompleteEvents.delete(terminal.event);
      await this.nativeCustody.commit(observation);
      return;
    }
    await this.#commit(active);
  }
  #terminalObservation(active: AttemptObservation, response: CanonicalResponse): NamedFallbackTerminalObservation {
    const dispatch = this.#dispatch.get(active.member.primary);
    const serving = active.member.primary.deployment.upstreamModelId === active.servingModel ? active.member.primary : active.member.targets.find((binding) => binding.deployment.upstreamModelId === active.servingModel);
    if (dispatch === undefined || serving === undefined && active.member.kind !== 'default' || active.nativeProjection === undefined) throw this.invalid('');
    return { member: active.member, dispatchTarget: structuredClone(dispatch), serving, servingModel: active.servingModel, blocks: active.nativeProjection.blocks(), response: structuredClone(response) };
  }
  async #commit(active: AttemptObservation): Promise<void> {
    const response = active.result?.responses[0];
    if (response === undefined || this.nativeCustody === undefined) throw this.invalid('');
    try { await this.nativeCustody.commit(this.#terminalObservation(active, response)); }
    finally { active.clear(); this.#ready = undefined; }
  }
  discard(): void { this.#active?.clear(); this.#ready?.clear(); this.#active = undefined; this.#ready = undefined; this.#finalView = undefined; this.#finalWire = undefined; this.#finalObservation = undefined; }
}

class AttemptObservation {
  readonly #observations: AnthropicFallbackObservation[] = [];
  readonly #pending: AnthropicFallbackObservation[] = [];
  readonly #staged: OpenContinuation[] = [];
  #bytes = 0;
  #serving: string;
  #startModel: string | undefined;
  #usage: Usage | undefined;
  #accumulator: ProviderUsageAccumulator | undefined;
  #initialBeta: JsonObject = {};
  #effectiveBeta: JsonObject = {};
  #latestBeta: JsonObject = {};
  #sawBeta = false;
  #stopReason: string | null = null;
  #stopSequence: string | null | undefined;
  #stream = false;
  #boundaryCount = 0;
  readonly #observedModels = new Set<string>();
  finished = false;
  result: ModelInvocationResult | undefined;
  get servingModel(): string { return this.#serving; }
  get streaming(): boolean { return this.#stream; }
  constructor(readonly member: MemberPlan, readonly maximumBytes: number, readonly nativeProjection?: CheckedAnthropicNativeProjection) { this.#serving = member.primary.deployment.upstreamModelId; }
  #model(model: string): void {
    if (this.member.kind === 'default') {
      if (!isNativeFallbackModelIdentity(model)) throw new TypeError('invalid provider-managed model identity');
      return;
    }
    if (model !== this.member.primary.deployment.upstreamModelId && !this.member.targets.some((binding) => binding.deployment.upstreamModelId === model)) throw new TypeError('unadmitted serving identity');
  }
  #boundary(block: JsonObject, index: number): void {
    const from = (block['from'] as JsonObject)['model'];
    const to = (block['to'] as JsonObject)['model'];
    if (typeof to !== 'string') throw new TypeError('inconsistent serving boundary');
    // A pre-output handoff starts at the serving model, then still reports
    // the original requested-to-serving boundary as its first content block.
    const preOutput = this.#stream && this.#boundaryCount === 0 && index === 0 && to !== this.member.primary.deployment.upstreamModelId && from === this.member.primary.deployment.upstreamModelId && to === this.#startModel && to === this.#serving;
    if (!preOutput && from !== this.#serving) throw new TypeError('inconsistent serving boundary');
    this.#model(to);
    const rank = (model: string) => this.member.targets.findIndex((binding) => binding.deployment.upstreamModelId === model);
    if (this.member.kind === 'default') {
      if (to === from) throw new TypeError('self serving boundary');
    } else if (!preOutput && rank(to) <= rank(this.#serving)) throw new TypeError('unordered serving boundary');
    this.#observedModels.add(String(from));
    this.#observedModels.add(to);
    this.#boundaryCount += 1;
    this.#serving = to;
  }
  #iterations(usage: JsonObject, terminal: boolean, checkObserved = false): void {
    const iterations = usage['iterations'];
    if (!Array.isArray(iterations)) return;
    for (const raw of iterations) {
      const iteration = raw as JsonObject;
      const type = iteration['type'];
      const model = iteration['model'];
      if (type !== 'message' && type !== 'fallback_message') continue;
      if (model === null && type === 'message') continue;
      if (typeof model !== 'string') throw new TypeError('serving iteration model');
      this.#model(model);
      const rank = (value: string) => this.member.targets.findIndex((binding) => binding.deployment.upstreamModelId === value);
      // Sampling records may repeat and interleave other usage arms; only the
      // documented terminal serving bound is used, never an invented total.
      if ((terminal || checkObserved) && !this.#observedModels.has(model)) throw new TypeError('iteration names an unobserved serving segment');
      if (this.member.kind !== 'default' && terminal && rank(model) > rank(this.#serving)) throw new TypeError('iteration names a hop beyond the final serving model');
      if (terminal && this.#boundaryCount === 0 && this.#serving !== this.member.primary.deployment.upstreamModelId && type === 'message' && model === this.member.primary.deployment.upstreamModelId) throw new TypeError('primary attempt contradicts marker-free sticky target');
      if (this.member.kind !== 'default' && type === 'fallback_message' && !this.member.targets.some((binding) => binding.deployment.upstreamModelId === model)) throw new TypeError('serving iteration is not a fallback target');
      if (terminal && type === 'fallback_message' && model !== this.#serving) throw new TypeError('serving iteration contradicts terminal model');
    }
  }
  capture(snapshot: AnthropicFallbackObservation, profile: ProviderProfile): void {
    this.#bytes += new TextEncoder().encode(JSON.stringify(snapshot)).byteLength + 16;
    if (this.#bytes > this.maximumBytes || this.finished) throw new TypeError('selected observation bound exceeded');
    this.#observations.push(structuredClone(snapshot));
    this.#pending.push(structuredClone(snapshot));
    if (snapshot.kind === 'message') {
      this.#model(snapshot.model);
      this.#observedModels.add(snapshot.model);
      for (const boundary of snapshot.boundaries) this.#boundary(boundary.block, boundary.index);
      if (snapshot.boundaries.length > 0 && this.#serving !== snapshot.model) throw new TypeError('buffered final identity mismatch');
      this.#serving = snapshot.model;
      this.#startModel = snapshot.model;
      this.#iterations(snapshot.usage, true);
      this.#usage = normalizeProviderUsage(counts(snapshot.usage), profile);
      this.#effectiveBeta = beta(snapshot.usage);
      this.#sawBeta = Object.keys(this.#effectiveBeta).length > 0;
      this.#stopReason = snapshot.stopReason;
      this.#stopSequence = snapshot.stopSequence;
      this.finished = true;
    } else if (snapshot.kind === 'start') {
      if (this.#startModel !== undefined) throw new TypeError('repeated start');
      this.#stream = true;
      this.#model(snapshot.model);
      this.#observedModels.add(snapshot.model);
      this.#iterations(snapshot.usage, false);
      this.#serving = snapshot.model;
      this.#startModel = snapshot.model;
      this.#accumulator = new ProviderUsageAccumulator(profile);
      this.#usage = this.#accumulator.apply(counts(snapshot.usage));
      this.#initialBeta = beta(snapshot.usage);
      this.#effectiveBeta = { ...this.#initialBeta };
      this.#sawBeta = Object.keys(this.#initialBeta).length > 0;
    } else if (snapshot.kind === 'boundary') this.#boundary(snapshot.block, snapshot.index);
    else if (snapshot.kind === 'usage') {
      if (this.#accumulator === undefined) throw new TypeError('usage before start');
      this.#iterations(snapshot.usage, false);
      this.#usage = this.#accumulator.apply(counts(snapshot.usage));
      this.#latestBeta = beta(snapshot.usage);
      this.#sawBeta ||= Object.keys(this.#latestBeta).length > 0;
      for (const [key, value] of Object.entries(this.#latestBeta)) if (value !== null) this.#effectiveBeta = { ...this.#effectiveBeta, [key]: structuredClone(value) };
      this.#stopReason = snapshot.stopReason;
      this.#stopSequence = snapshot.stopSequence;
    } else if (snapshot.kind === 'stop') {
      if (this.#startModel === undefined || this.#stopReason === null) throw new TypeError('stop before terminal usage');
      for (const observation of this.#observations) {
        if (observation.kind === 'start' || observation.kind === 'usage') this.#iterations(observation.usage, false, true);
      }
      this.#iterations(this.#effectiveBeta, true);
      this.finished = true;
    }
  }
  checkResponse(response: CanonicalResponse, created: boolean): void {
    if (this.#startModel === undefined || response.model !== this.#startModel || !same(response.usage, this.#usage)) throw new TypeError('decoded selected facts disagree');
    const actualBeta = response.extensions?.['anthropic.messages']?.['usage'];
    const expectedBeta = !this.#sawBeta ? undefined : { effective: this.#effectiveBeta, ...(this.#stream ? { message_start: this.#initialBeta, ...(!created ? { message_delta: this.#latestBeta } : {}) } : {}) };
    if (actualBeta === undefined ? expectedBeta !== undefined : expectedBeta === undefined || !same(actualBeta, expectedBeta)) throw new TypeError('decoded beta accounting disagrees');
    if (!created) {
      this.nativeProjection?.validateResponse(response);
      if (!this.finished || response.termination?.nativeReason !== this.#stopReason || (response.extensions?.['anthropic.messages']?.['stopSequence'] ?? null) !== (this.#stopSequence ?? null)) throw new TypeError('decoded terminal facts disagree');
      for (const observation of this.#observations) if (observation.kind === 'message') for (const boundary of observation.boundaries) {
        const item = response.output[boundary.index];
        if (item?.type !== 'opaque' || item.nativeType !== 'fallback' || !same(item.data, boundary.block)) throw new TypeError('decoded boundary disagrees');
      }
    }
  }
  checkBoundary(index: number, value: unknown): void {
    const observation = this.#observations.find((entry) => entry.kind === 'boundary' && entry.index === index);
    if (observation?.kind !== 'boundary' || !same(value, observation.block)) throw new TypeError('decoded boundary disagrees');
  }
  evidence(terminal = false): Evidence { return { attempt: this, servingModel: this.#serving, observations: structuredClone(terminal ? this.#observations : this.#pending) }; }
  consumePending(): void { this.#pending.length = 0; }
  stage(open: OpenContinuation): void {
    this.#bytes += new TextEncoder().encode(JSON.stringify(open)).byteLength + 16;
    if (this.#bytes > this.maximumBytes) throw new TypeError('staged continuation bound exceeded');
    this.#staged.push(structuredClone(open));
  }
  clear(): void { this.#observations.length = 0; this.#pending.length = 0; this.#staged.length = 0; this.#bytes = 0; this.nativeProjection?.clear(); this.result = undefined; }
}
