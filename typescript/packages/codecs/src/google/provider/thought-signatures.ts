import { type FidelityIssue, type InputItem, type CanonicalResponseRequest, FidelityError } from '@tokedex/core/ir';

const GOOGLE_REPLAY_CODE = "provider.fidelity.google.thought_signature_replay";

// Gemini's documented stand-in for a thought signature the caller cannot
// produce. It admits the replayed call instead of rejecting the turn.
export const GOOGLE_SKIP_THOUGHT_SIGNATURE = btoa(
  "skip_thought_signature_validator",
);

export function googleReplayIssue(
  path: string,
  ownerPath: string,
  reason: string,
): FidelityIssue {
  return {
    code: GOOGLE_REPLAY_CODE,
    path,
    relatedPaths: [`${ownerPath}.assistantMessageId`, `${ownerPath}.id`],
    feature: "Google thought-signature replay",
    fidelity: "unsupported",
    reason,
  };
}

function carriesGoogleSignature(value: { readonly providerState?: unknown }): boolean {
  const providerState = value.providerState;
  return (
    Array.isArray(providerState) &&
    providerState.some(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        !Array.isArray(entry) &&
        (entry as Record<string, unknown>)["type"] ===
          "google.thought_signature",
    )
  );
}

/**
 * Router rule (deliberately stricter than Gemini's own): a replayed turn is
 * proven only by a valid signature on its own first functionCall part; later
 * parallel calls replay unsigned, a signature on a text or reasoning part
 * proves nothing about the calls, and every part goes back exactly as it
 * arrived. Gemini's measured rule is laxer: it signs a step if any of its
 * functionCall parts carries a valid signature, emitted on the first.
 */
// Another Gemini model may require the signature, so a marked call replays
// unsigned only to the model that returned it (or that model's pinned version).
function returnedUnsignedBy(item: InputItem, model: string): boolean {
  const marker = item.extensions?.["google.gemini"]?.["returnedUnsigned"];
  if (typeof marker !== "string") return false;
  const bare = (id: string) => id.replace(/^models\//u, "");
  const [returned, target] = [bare(marker), bare(model)];
  return returned === target || (returned.startsWith(target) && /^-\d+$/u.test(returned.slice(target.length)));
}

export function signedAssistantTurns(items: readonly InputItem[], model: string): ReadonlySet<string> {
  const signed = new Set<string>();
  const seen = new Set<string>();
  for (const item of items) {
    if (item.type !== "function_call") continue;
    if (seen.has(item.assistantMessageId)) continue;
    seen.add(item.assistantMessageId);
    // A call Gemini itself returned unsigned (a model that does not think)
    // replays as it arrived; the SDK's Chat replay marks it.
    if (carriesGoogleSignature(item) || returnedUnsignedBy(item, model)) signed.add(item.assistantMessageId);
  }
  return signed;
}

/**
 * The item set signedAssistantTurns must be run over: instructions plus input,
 * exactly as encodeContents assembles them, so that the first call it finds in
 * a turn is the first call the wire carries. Both call sites share this so a
 * degradation report can never disagree with what the wire actually carries.
 */
export function assistantReplayItems(
  request: CanonicalResponseRequest,
): readonly InputItem[] {
  const instructions = Array.isArray(request.instructions)
    ? (request.instructions as readonly InputItem[])
    : [];
  const input = Array.isArray(request.input)
    ? (request.input as readonly InputItem[])
    : [];
  return [...instructions, ...input];
}

export function googleState(
  value: { readonly providerState?: unknown },
  path: string,
  ownerPath = path,
  required = false,
): string | undefined {
  const providerState = value.providerState;
  if (providerState === undefined) {
    if (required)
      throw new FidelityError([
        googleReplayIssue(
          path,
          ownerPath,
          "Google requires the original thoughtSignature on replayed model output",
        ),
      ]);
    return undefined;
  }
  if (!Array.isArray(providerState) || providerState.length !== 1) {
    throw new FidelityError([
      googleReplayIssue(
        path,
        ownerPath,
        "Google requires exactly one thoughtSignature replay state",
      ),
    ]);
  }
  const state = providerState[0];
  if (
    typeof state !== "object" ||
    state === null ||
    Array.isArray(state) ||
    (state as Record<string, unknown>)["type"] !== "google.thought_signature" ||
    typeof (state as Record<string, unknown>)["signature"] !== "string" ||
    (state as Record<string, unknown>)["signature"] === "" ||
    (state as Record<string, unknown>)["encoding"] !== "base64"
  ) {
    throw new FidelityError([
      googleReplayIssue(
        path,
        ownerPath,
        "the replay state is not a valid Google thoughtSignature carrier",
      ),
    ]);
  }
  return (state as { readonly signature: string }).signature;
}
