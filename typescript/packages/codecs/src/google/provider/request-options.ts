import { REVIEWED_GEMINI_THINKING_LEVELS, REVIEWED_GEMINI_REFUSED_CONTROLS } from '../reviewed-google-facts.generated.js';
import type { CanonicalResponseRequest, ProviderProfile, FidelityIssue } from '@tokedex/core/ir';

export type GeminiGenerateContentBody = Readonly<Record<string, unknown>>;

/** Trusted provider-construction choice, never decoded from a public request. */
export type GeminiRequestContract =
  | "google.generate-content.request.v1"
  | "google.generate-content.request.v2";

export interface GeminiRequestOptions {
  readonly requestContract?: GeminiRequestContract;
  /**
   * A provider option or default naming a field the encoder writes replaces
   * that field, as the legacy Chat translator let it. Only the SDK's Chat lane
   * asks for this; every other caller has the collision refused.
   */
  readonly passthroughWins?: boolean;
  /**
   * The model's reviewed thinking levels, lowest first, in place of the
   * catalogue record for its id.
   */
  readonly thinkingLevels?: readonly string[];
  /**
   * The generation controls the model refuses, in place of the catalogue
   * record for its id.
   */
  readonly refusedControls?: readonly GeminiRefusedControl[];
}

/** A generation control a Gemini model can refuse with an error. */
export type GeminiRefusedControl = "penalties" | "logprobs";

/** The issue code of a generation control the model refuses. */
export const GEMINI_GENERATION_CONTROL_REFUSED =
  "provider.google.generation_control_refused";

export function assertGeminiRequestContract(
  requestContract: unknown,
): GeminiRequestContract {
  if (
    requestContract !== "google.generate-content.request.v1" &&
    requestContract !== "google.generate-content.request.v2"
  ) {
    throw new TypeError(`Google request contract is not installed: ${String(requestContract)}`);
  }
  return requestContract;
}

export function requestContractOf(options: GeminiRequestOptions): GeminiRequestContract {
  return assertGeminiRequestContract(
    options.requestContract ?? "google.generate-content.request.v1",
  );
}

/**
 * The thinking levels the catalogue reviews for the request's model, lowest
 * first: an explicit list wins, then the reviewed record of the model id. An
 * unreviewed id has none, so its effort is sent as named and Gemini decides.
 */
export function geminiThinkingLevels(
  model: string,
  options: GeminiRequestOptions = {},
): readonly string[] | undefined {
  return options.thinkingLevels ?? REVIEWED_GEMINI_THINKING_LEVELS.get(model);
}

/**
 * The generation controls the catalogue reviews the request's model as
 * refusing: an explicit list wins, then the reviewed record of the model id.
 * An unreviewed id refuses none, so they are sent and Gemini decides.
 */
export function geminiRefusedControls(
  model: string,
  options: GeminiRequestOptions = {},
): readonly GeminiRefusedControl[] {
  return (
    options.refusedControls ?? REVIEWED_GEMINI_REFUSED_CONTROLS.get(model) ?? []
  );
}

export function refusedControlIssues(
  request: CanonicalResponseRequest,
  profile: ProviderProfile,
  options: GeminiRequestOptions,
): FidelityIssue[] {
  const refused = geminiRefusedControls(request.model, options);
  const issue = (
    path: string,
    feature: string,
    reason: string,
  ): FidelityIssue => ({
    code: GEMINI_GENERATION_CONTROL_REFUSED,
    path,
    feature,
    fidelity: "unsupported",
    reason,
    providerProfileId: profile.id,
  });
  const issues: FidelityIssue[] = [];
  if (refused.includes("penalties")) {
    for (const [field, feature] of [
      ["presencePenalty", "presence penalty"],
      ["frequencyPenalty", "frequency penalty"],
    ] as const) {
      // Zero is no penalty, and the encoder leaves it out.
      if (request[field])
        issues.push(
          issue(
            `$.${field}`,
            feature,
            "This Gemini model refuses presence and frequency penalties.",
          ),
        );
    }
  }
  // Turning logprobs off asks for nothing the model refuses.
  if (
    refused.includes("logprobs") &&
    (request.logprobs?.enabled === true ||
      request.logprobs?.topLogprobs != null)
  )
    issues.push(
      issue(
        "$.logprobs",
        "logprobs",
        "This Gemini model refuses log probabilities.",
      ),
    );
  return issues;
}

/**
 * The request extension holding Gemini `generationConfig` fields with no
 * canonical home, which the Gemini encoder merges field by field into the
 * generationConfig it writes. Unlike the `google.gemini` passthrough, it is
 * never spread onto the request body.
 */
export const GEMINI_GENERATION_CONFIG_EXTENSION = "google.gemini.generation-config";

/** The Gemini `generationConfig` fields the canonical request itself writes. */
export function canonicalGenerationConfigKeys(request: CanonicalResponseRequest): ReadonlySet<string> {
  const keys = new Set<string>();
  const add = (value: unknown, ...fields: string[]) => { if (value != null) for (const field of fields) keys.add(field); };
  add(request.temperature, "temperature");
  add(request.topP, "topP");
  add(request.topK, "topK");
  add(request.maxOutputTokens, "maxOutputTokens");
  add(request.stop, "stopSequences");
  add(request.candidateCount, "candidateCount");
  add(request.frequencyPenalty, "frequencyPenalty");
  add(request.presencePenalty, "presencePenalty");
  add(request.seed, "seed");
  add(request.logprobs, "responseLogprobs");
  add(request.logprobs?.topLogprobs, "logprobs");
  add(request.reasoning?.budgetTokens ?? request.reasoning?.effort ?? request.reasoning?.includeThoughts, "thinkingConfig");
  if (request.text?.format?.type === "json_object") keys.add("responseMimeType");
  if (request.text?.format?.type === "json_schema") { keys.add("responseMimeType"); keys.add("responseJsonSchema"); }
  return keys;
}
