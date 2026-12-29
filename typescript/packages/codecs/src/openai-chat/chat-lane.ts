import type {
  AdmissionProvider,
  CanonicalRequestContext,
  ChatDelta,
  ChatRequest,
  ChatRequestContext,
  ChatResponse,
} from "@tokedex/core";
import { admitProviderRequest, ConfigurationError, FidelityAdmissionVeto, ProviderError } from "@tokedex/core";
import {
  FidelityError,
  type CanonicalResponseRequest,
  type FidelityDecision,
  type ModelInvocationResult,
  type ModelStreamEvent,
} from "@tokedex/core/ir";
import { decodeChatSdkRequest } from './sdk/decode-request.js';
import { encodeReplayableChatSdkResponse } from './sdk/encode-response.js';
import { encodeReplayableChatSdkStream } from './sdk/encode-stream.js';
import { scopeChatRequest } from "./chat-scope.js";
import { cancelledRequest, whileActive } from '@tokedex/core/internal/cancellation';

/** The canonical half of a provider client, which its Chat-lane methods run on. */
export interface CanonicalChatTarget extends AdmissionProvider {
  /** The request as this target sends it, with its client's defaults merged in. */
  withDefaults?(request: CanonicalResponseRequest): CanonicalResponseRequest;
  invoke(request: CanonicalResponseRequest, ctx: CanonicalRequestContext): Promise<ModelInvocationResult>;
  streamEvents(request: CanonicalResponseRequest, ctx: CanonicalRequestContext): AsyncIterable<ModelStreamEvent>;
}

export interface CanonicalChatOptions {
  /** Attach the verbatim upstream body, as the provider captured it, as `raw`. */
  readonly keepRaw?: boolean;
  /** Read provider-specific extras off the verbatim body into `providerMetadata`. */
  readonly responseMetadata?: (raw: unknown) => ChatResponse["providerMetadata"];
}

/**
 * A provider's `chat()` on its canonical encoder: decode the ChatRequest, drop
 * what it addresses to other targets, admit the rest as `respond` would, at
 * the call's fidelity policy (`best_effort` unless set), invoke, and project
 * the result back with the decision on `fidelity`.
 */
export async function chatThroughCanonical(
  target: CanonicalChatTarget,
  request: ChatRequest,
  ctx: ChatRequestContext,
  options: CanonicalChatOptions = {},
): Promise<ChatResponse> {
  const { canonical, fidelity } = await admitChatRequest(target, request, ctx);
  let raw: { readonly value: unknown } | undefined;
  const capture = options.keepRaw === true || options.responseMetadata !== undefined;
  const result = await unrepresentable(target, () => target.invoke(canonical, {
    ...canonicalContext(ctx, fidelity),
    ...(capture ? { captureRaw: (value: unknown) => { raw = { value }; } } : {}),
  }));
  const response = await projected(target, request.model, () => encodeReplayableChatSdkResponse(result));
  const providerMetadata = raw === undefined ? undefined : options.responseMetadata?.(raw.value);
  return {
    ...response,
    fidelity,
    ...(providerMetadata !== undefined ? { providerMetadata } : {}),
    ...(options.keepRaw === true && raw !== undefined ? { raw: raw.value } : {}),
  };
}

/** A provider's `stream()` on its canonical encoder; nothing runs until the caller iterates. */
export async function* streamThroughCanonical(
  target: CanonicalChatTarget,
  request: ChatRequest,
  ctx: ChatRequestContext,
): AsyncGenerator<ChatDelta, void, void> {
  const { canonical, fidelity } = await admitChatRequest(target, { ...request, stream: true }, ctx);
  const events = target.streamEvents(canonical, canonicalContext(ctx, fidelity))[Symbol.asyncIterator]();
  let exhausted = false;
  try {
    // The encoder runs when the stream opens, so its refusal surfaces on the first step.
    const first = await unrepresentable(target, () => events.next());
    const deltas = encodeReplayableChatSdkStream(resumed(first, events, () => { exhausted = true; }));
    let reported = false;
    while (true) {
      const step = await projected(target, request.model, () => deltas.next());
      if (step.done === true) return;
      yield reported ? step.value : { ...step.value, fidelity };
      reported = true;
    }
  } finally {
    // A caller that stops early, or an answer with no Chat projection, leaves
    // the upstream stream open until it is returned. A failed cleanup must not
    // replace the stream's own outcome.
    if (!exhausted) await Promise.resolve(events.return?.()).catch(() => undefined);
  }
}

async function* resumed(
  first: IteratorResult<ModelStreamEvent>,
  rest: AsyncIterator<ModelStreamEvent>,
  onDone: () => void,
): AsyncGenerator<ModelStreamEvent, void, void> {
  for (let step = first; ; step = await rest.next()) {
    if (step.done === true) return onDone();
    yield step.value;
  }
}

async function admitChatRequest(
  target: AdmissionProvider & Pick<CanonicalChatTarget, "withDefaults">,
  request: ChatRequest,
  ctx: ChatRequestContext,
): Promise<{ readonly canonical: CanonicalResponseRequest; readonly fidelity: FidelityDecision }> {
  let admitted: { readonly canonical: CanonicalResponseRequest; readonly fidelity: FidelityDecision };
  try {
    const policy = ctx.fidelity ?? "best_effort";
    const decoded = decodeChatSdkRequest(request);
    const scoped = target.profile === undefined ? { request: decoded, issues: [] } : scopeChatRequest(decoded, target.profile, policy);
    refuseSeveralCandidates(scoped.request, target.withDefaults?.bind(target));
    const decision = admitProviderRequest(target, scoped.request, policy);
    admitted = {
      canonical: scoped.request,
      fidelity: scoped.issues.length === 0 ? decision : { ...decision, issues: [...(decision.issues ?? []), ...scoped.issues] },
    };
  } catch (error) {
    throw refusal(target, error);
  }
  try {
    return { ...admitted, fidelity: await whileActive(ctx.signal, () => ctx.admitFidelity?.(admitted.fidelity), () => cancelledRequest(target.name, request.model)) ?? admitted.fidelity };
  } catch (error) {
    if (ctx.signal.aborted) throw cancelledRequest(target.name, request.model);
    throw new FidelityAdmissionVeto(error);
  }
}

/**
 * A Chat response holds one candidate, and a stream would publish the first
 * before the second fails, so a request for several is refused before
 * dispatch, whether the call or the client's defaults ask for them.
 */
export function refuseSeveralCandidates(
  request: CanonicalResponseRequest,
  withDefaults?: (request: CanonicalResponseRequest) => CanonicalResponseRequest,
): void {
  const several = severalCandidatesPath(request);
  if (several !== undefined)
    throw new FidelityError([{ path: several, feature: "several response candidates on the Chat lane", fidelity: "unsupported" }], "request");
  const byDefault = withDefaults === undefined ? undefined : severalCandidatesPath(withDefaults(request));
  if (byDefault !== undefined)
    throw new FidelityError([{ path: byDefault, feature: "several response candidates on the Chat lane", fidelity: "unsupported", reason: "set by the client's defaultArgs" }], "request");
}

function severalCandidatesPath(request: CanonicalResponseRequest): string | undefined {
  if ((request.candidateCount ?? 1) > 1) return "$.candidateCount";
  // A Gemini client's defaults ride its body extension rather than a namespace.
  const bags = [
    ...Object.entries(request.providerOptions?.other ?? {}).map(([namespace, options]) => [`$.providerOptions.${namespace}`, options] as const),
    ...Object.entries(request.extensions ?? {}).map(([namespace, options]) => [`$.extensions.${namespace}`, options] as const),
  ];
  for (const [path, options] of bags) {
    if (typeof options !== "object" || options === null) continue;
    const bag = options as Readonly<Record<string, unknown>>;
    if (typeof bag["n"] === "number" && bag["n"] > 1) return `${path}.n`;
    const generationConfig = bag["generationConfig"];
    const count = typeof generationConfig === "object" && generationConfig !== null && !Array.isArray(generationConfig)
      ? (generationConfig as Readonly<Record<string, unknown>>)["candidateCount"] : undefined;
    if (typeof count === "number" && count > 1) return `${path}.generationConfig.candidateCount`;
  }
  return undefined;
}

async function unrepresentable<T>(target: AdmissionProvider, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw error instanceof FidelityError && error.phase === "request" ? refusal(target, error) : error;
  }
}

// A Chat response holds one candidate of text, reasoning and tool calls; an
// answer it cannot hold is an invalid upstream response, never a partial one.
async function projected<T>(target: AdmissionProvider, model: string, project: () => T | Promise<T>): Promise<T> {
  try {
    return await project();
  } catch (error) {
    if (!(error instanceof FidelityError)) throw error;
    throw new ProviderError({
      kind: "Provider",
      subkind: "ServerError",
      provider: target.name,
      model,
      invalidResponse: true,
      clientSafeDetail: "response has no Chat projection",
      message: `${target.name}: upstream response has no Chat projection`,
    });
  }
}

function canonicalContext(ctx: ChatRequestContext, fidelity: FidelityDecision): CanonicalRequestContext {
  return {
    signal: ctx.signal,
    ...(ctx.promptCacheScope !== undefined ? { promptCacheScope: ctx.promptCacheScope } : {}),
    ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
    ...(ctx.remainingMs !== undefined ? { remainingMs: ctx.remainingMs } : {}),
    fidelity,
  };
}

// The Chat-lane runner reports any untyped throw as a provider bug, so a
// request the wire cannot carry is refused as a typed configuration error.
function refusal(target: AdmissionProvider, error: unknown): unknown {
  if (error instanceof FidelityError) {
    return new ConfigurationError({
      kind: "Configuration",
      subkind: "UnsupportedRequest",
      message: `${target.name}: ${error.message}`,
      cause: error,
    });
  }
  if (error instanceof TypeError) {
    return new ConfigurationError({
      kind: "Configuration",
      subkind: "InvalidConfig",
      message: `${target.name}: ${error.message}`,
      cause: error,
    });
  }
  return error;
}
