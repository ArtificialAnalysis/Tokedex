import {
  CanonicalStreamAccumulator,
  applyProviderDegradations,
  FidelityError,
  analyzeFunctionInputSchemas,
  canonicalJson,
  createCanonicalIdGenerator,
  evaluateProviderConstraints,
  fidelityReport,
  mergeFidelityReports,
  analyzeReasoningEffort,
  normalizeProviderUsage,
  type CanonicalResponse,
  type CanonicalStreamEvent,
  type CanonicalResponseRequest,
  type FidelityIssue,
  type FidelityPolicy,
  type InputContentPart,
  type InputItem,
  type JsonObject,
  type JsonValue,
  type ModelInvocationResult,
  type ModelStreamEvent,
  type OutputContentPart,
  type OutputItem,
  type ProviderIngressContext,
  type ProviderEgressContext,
  type ProviderProfile,
  type ProviderRequestAnalysis,
  type ProviderRequestFeature,
  type GoogleThoughtSignatureReplayState,
  type Termination,
  type ToolDefinition,
  type Usage,
} from "@tokedex/core/ir";
import { finite, object } from "../shared/wire.js";
import { responseStatus } from "../shared/termination.js";
import { audioFormatMediaType } from "../shared/audio-format.js";
import { omittedFileNameIssues } from "../shared/file-name.js";
import { foreignFileReferenceIssues } from "../shared/file-reference.js";
import {
  documentCitationFeatures,
  documentCitationIssues,
  documentCitationsDegradation,
  documentContextIssues,
  isAnthropicCitation,
  replayedCitationIssues,
  withDocumentContext,
} from "../shared/anthropic-document.js";
import { unsupportedPdfDetailIssues } from "../shared/file-detail.js";
import { originalImageDetailIssues } from "../shared/original-image-detail.js";
import { geminiPassthroughBags, geminiSystemItem } from "../shared/passthrough.js";
import {
  REVIEWED_GEMINI_REFUSED_CONTROLS,
  REVIEWED_GEMINI_THINKING_LEVELS,
} from "./reviewed-google-facts.generated.js";
import { videoMetadataProblem } from "./video-metadata.js";
import { GeminiSearchCalls, withGeminiSearch } from "./translated-search.js";
import {
  GEMINI_BUILT_IN_TOOLS,
  GEMINI_BUILT_IN_TOOLS_EXTENSION,
  GEMINI_SERVER_TOOL_PARTS,
  builtInToolProblem,
  isGeminiServerToolItem,
  retrievalConfigProblem,
  serverToolPartKind,
  serverToolPartProblem,
  type GeminiBuiltInTool,
  type GeminiServerToolPart,
} from "./built-in-tools.js";
import { textFollowsAttachment, wholeToolResultPaths } from "../shared/tool-result-order.js";
import {
  foreignAnthropicBetaDegradation,
  foreignAnthropicBetaFeature,
  foreignAnthropicBetaIssue,
  hasForeignAnthropicBetas,
  hasOtherAnthropicOptions,
} from "../shared/foreign-anthropic-beta.js";
import {
  foreignCacheBreakpointDegradation,
  foreignCacheBreakpointFeature,
  foreignCacheBreakpointIssue,
  hasForeignCacheBreakpoints,
} from "../shared/foreign-cache-breakpoint.js";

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

function requestContractOf(options: GeminiRequestOptions): GeminiRequestContract {
  return assertGeminiRequestContract(
    options.requestContract ?? "google.generate-content.request.v1",
  );
}

function json(value: unknown, path: string): JsonValue {
  try {
    return canonicalJson(value);
  } catch (error) {
    throw new TypeError(
      `${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
const GOOGLE_REPLAY_CODE = "provider.fidelity.google.thought_signature_replay";
const GOOGLE_FUNCTION_TOOL_CODE =
  "provider.fidelity.google.function_tool_required";
const GOOGLE_SERIAL_TOOL_INSTRUCTION =
  "Call at most one function before receiving its result.";
// Gemini's documented stand-in for a thought signature the caller cannot
// produce. It admits the replayed call instead of rejecting the turn.
const GOOGLE_SKIP_THOUGHT_SIGNATURE = btoa(
  "skip_thought_signature_validator",
);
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

function refusedControlIssues(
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
      if (request[field] != null)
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

function googleReplayIssue(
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

function signedAssistantTurns(items: readonly InputItem[], model: string): ReadonlySet<string> {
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
function assistantReplayItems(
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

function googleState(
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

function hasNativeFunctionResponse(item: InputItem): boolean {
  const native = item.extensions?.["google.gemini"]?.functionResponse;
  return typeof native === "object" && native !== null && !Array.isArray(native);
}

/** A Gemini client's own choice wins; otherwise a result carries the id Gemini gave its call. */
function responseIdPresent(item: InputItem & { readonly callId: string }, providerCallIds: ReadonlySet<string>): boolean {
  const present = item.extensions?.["google.gemini"]?.functionResponseIdPresent;
  return typeof present === "boolean" ? present : providerCallIds.has(item.callId);
}

/** A tool result sent whole, as parts after its response, is disclosed once. */
function wholeToolResultIssues(request: CanonicalResponseRequest): FidelityIssue[] {
  const paths = wholeToolResultPaths(
    request,
    (item) => item.type === "function_call_output" && !hasNativeFunctionResponse(item),
  );
  if (paths.length === 0) return [];
  const one = paths.length === 1;
  return [
    {
      code: "provider.google.tool_result_relocated",
      path: paths[0]!,
      feature: "tool-result text",
      fidelity: "lossless_transform",
      reason: `A function response's text is read before the parts that follow it, so ${one ? "one" : paths.length} tool result${one ? "" : "s"} with text after an attachment ${one ? "is" : "are"} sent whole, in order, as parts after the response.`,
    },
  ];
}

function binaryPart(
  part: Exclude<InputContentPart, { type: "input_text" }>,
  path: string,
): unknown {
  const controls = partControls(part, path);
  if (part.source.type === "base64")
    return {
      inlineData: { mimeType: part.source.mediaType, data: part.source.data },
      ...controls,
    };
  if (part.source.type === "url")
    return {
      fileData: { mimeType: mimeFor(part), fileUri: part.source.url },
      ...controls,
    };
  throw new FidelityError([
    {
      path,
      feature: "file_id",
      fidelity: "unsupported",
      reason: "Gemini requires a provider-owned uploaded URI",
    },
  ]);
}
// A media part's `google.gemini` extension carries Gemini's own Part controls,
// sent on its Part as given: `mediaResolution` on any medium, and a video's
// per-clip `videoMetadata`. Any other field there has no reviewed meaning on
// a Part, so it is refused rather than sent or dropped.
function partControls(
  part: Exclude<InputContentPart, { type: "input_text" }>,
  path: string,
): { readonly videoMetadata?: JsonObject; readonly mediaResolution?: JsonObject } {
  const extension = part.extensions?.["google.gemini"];
  if (extension === undefined) return {};
  const at = `${path}.extensions.google.gemini`;
  const unexpected = Object.keys(extension).find(
    (key) => key !== "mediaResolution" && (key !== "videoMetadata" || part.type !== "input_video"),
  );
  if (unexpected !== undefined)
    throw new FidelityError([
      {
        path: `${at}.${unexpected}`,
        feature: part.type === "input_video" ? "Gemini video part field" : "Gemini media part field",
        fidelity: "unsupported",
      },
    ]);
  const resolution = extension["mediaResolution"];
  if (
    resolution !== undefined &&
    (typeof resolution !== "object" || resolution === null || Array.isArray(resolution))
  )
    throw new FidelityError([
      { path: `${at}.mediaResolution`, feature: "mediaResolution", fidelity: "unsupported", reason: "expected an object" },
    ]);
  const mediaResolution = resolution === undefined ? {} : { mediaResolution: resolution as JsonObject };
  const metadata = extension["videoMetadata"];
  if (metadata === undefined) return mediaResolution;
  const problem =
    typeof metadata === "object" && metadata !== null && !Array.isArray(metadata)
      ? videoMetadataProblem(metadata as JsonObject)
      : { at: "", reason: "expected an object" };
  if (problem !== undefined)
    throw new FidelityError([
      {
        path: `${at}.videoMetadata${problem.at}`,
        feature: "videoMetadata",
        fidelity: "unsupported",
        reason: problem.reason,
      },
    ]);
  return { videoMetadata: metadata as JsonObject, ...mediaResolution };
}
function mimeFor(
  part: Exclude<InputContentPart, { type: "input_text" }>,
): string {
  if (part.source.type !== "base64" && part.source.mediaType != null)
    return part.source.mediaType;
  if (part.type === "input_audio" && part.format !== undefined)
    return audioFormatMediaType(part.format) ?? "audio/*";
  if (part.type === "input_image") return "image/*";
  if (part.type === "input_audio") return "audio/*";
  if (part.type === "input_video") return "video/*";
  return "application/octet-stream";
}
function inputParts(
  content: string | readonly InputContentPart[],
  path: string,
): unknown[] {
  if (typeof content === "string") return [{ text: content }];
  // A breakpoint is dropped here, and a Messages document's context goes just
  // before it as text; the request analysis reports both.
  return withDocumentContext(
    content,
    (part, index) =>
      part.type === "input_text"
        ? { text: part.text }
        : binaryPart(part, `${path}[${index}]`),
    (text) => ({ text }),
  );
}

function outputPart(part: OutputContentPart, path: string): unknown {
  const thoughtSignature =
    part.type === "output_text" || part.type === "reasoning_text"
      ? googleState(
          part,
          `${path}.providerState`,
          path.replace(/\.content\[\d+\]$/, ""),
        )
      : undefined;
  if (part.type === "output_text") {
    // Anthropic citations are dropped here; the request analysis reports them.
    if (
      part.annotations.some((annotation) => !isAnthropicCitation(annotation)) ||
      part.logprobs !== undefined
    )
      throw new FidelityError([
        { path, feature: "annotations/logprobs", fidelity: "unsupported" },
      ]);
    return {
      text: part.text,
      ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
    };
  }
  if (part.type === "reasoning_text")
    return {
      text: part.text,
      thought: true,
      ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
    };
  if (part.type === "output_media") {
    if (part.source.type === "base64")
      return {
        inlineData: { mimeType: part.source.mediaType, data: part.source.data },
      };
    if (part.source.type === "url")
      return {
        fileData: {
          mimeType: part.source.mediaType ?? `${part.modality}/*`,
          fileUri: part.source.url,
        },
      };
    throw new FidelityError([
      { path, feature: "file_id output media", fidelity: "unsupported" },
    ]);
  }
  throw new FidelityError([
    { path, feature: part.type, fidelity: "unsupported" },
  ]);
}

function encodeContents(
  request: CanonicalResponseRequest,
  policy: FidelityPolicy = "strict",
  requestContract: GeminiRequestContract = "google.generate-content.request.v1",
): {
  systemInstruction?: unknown;
  contents: readonly unknown[];
} {
  const substituteReplaySignature = policy !== "strict";
  const instructions: InputItem[] = [];
  if (typeof request.instructions === "string" && request.instructions !== "")
    instructions.push({
      type: "message",
      role: "developer",
      content: request.instructions,
    });
  else if (Array.isArray(request.instructions))
    instructions.push(...(request.instructions as readonly InputItem[]));
  const items: InputItem[] = [];
  if (typeof request.input === "string")
    items.push({ type: "message", role: "user", content: request.input });
  else if (Array.isArray(request.input))
    items.push(...(request.input as readonly InputItem[]));
  else
    throw new FidelityError([
      {
        path: "$.input",
        feature: (request.input as { readonly type: string }).type,
        fidelity: "unsupported",
      },
    ]);

  const systemParts: unknown[] = [];
  const contents: {
    role: "user" | "model";
    parts: unknown[];
    assistantMessageId?: string;
  }[] = [];
  const callNames = new Map<string, string>();
  // A result answers a call Gemini named by that id, so parallel calls to one
  // function are matched by id rather than by position.
  const providerCallIds = new Set<string>();
  const closedAssistantGroups = new Set<string>();
  const append = (
    role: "user" | "model",
    parts: unknown[],
    coalesce = false,
    assistantMessageId?: string,
  ): void => {
    const prior = contents.at(-1);
    if (role === "model") {
      if (assistantMessageId === undefined)
        throw new FidelityError([
          {
            path: "$.input",
            feature: "model item without assistantMessageId",
            fidelity: "unsupported",
          },
        ]);
      if (
        prior?.role === "model" &&
        prior.assistantMessageId === assistantMessageId
      ) {
        prior.parts.push(...parts);
        return;
      }
      if (closedAssistantGroups.has(assistantMessageId))
        throw new FidelityError([
          {
            path: "$.input",
            feature: "split assistantMessageId group",
            fidelity: "unsupported",
          },
        ]);
      if (prior?.role === "model" && prior.assistantMessageId !== undefined)
        closedAssistantGroups.add(prior.assistantMessageId);
      contents.push({ role, parts: [...parts], assistantMessageId });
      return;
    }
    if (prior?.role === "model" && prior.assistantMessageId !== undefined)
      closedAssistantGroups.add(prior.assistantMessageId);
    if (coalesce && prior?.role === role) prior.parts.push(...parts);
    else contents.push({ role, parts: [...parts] });
  };
  const all = [...instructions, ...items];
  const signedTurns = signedAssistantTurns(assistantReplayItems(request), request.model);
  all.forEach((item, index) => {
    const path = `$.input[${index}]`;
    if (geminiSystemItem(item)) {
      if (item.name !== undefined)
        throw new FidelityError([
          { path, feature: "named system message", fidelity: "unsupported" },
        ]);
      systemParts.push(...inputParts(item.content, `${path}.content`));
      return;
    }
    if (item.type === "message" && item.role === "user") {
      if (item.name !== undefined)
        throw new FidelityError([
          { path, feature: "named user message", fidelity: "unsupported" },
        ]);
      append("user", inputParts(item.content, `${path}.content`));
      return;
    }
    if (item.type === "message" && item.role === "assistant") {
      if (item.name !== undefined)
        throw new FidelityError([
          { path, feature: "named assistant message", fidelity: "unsupported" },
        ]);
      const parts =
        typeof item.content === "string"
          ? [{ text: item.content }]
          : item.content.map((part, partIndex) =>
              outputPart(part, `${path}.content[${partIndex}]`),
            );
      append("model", parts, true, item.assistantMessageId);
      return;
    }
    if (item.type === "reasoning") {
      const replayStateHead = item.providerState?.[0];
      if (replayStateHead?.type === "minimax.thinking")
        throw new FidelityError([
          {
            code: "provider.fidelity.google.foreign_reasoning_replay",
            path: `${path}.providerState`,
            relatedPaths: [`${path}.id`],
            feature: "MiniMax signed reasoning replay state",
            fidelity: "unsupported",
            reason: "Gemini cannot interpret or replay MiniMax signed thinking.",
          },
        ]);
      if (
        replayStateHead?.type === "bedrock.reasoning" ||
        replayStateHead?.type === "bedrock.redacted_reasoning"
      )
        throw new FidelityError([
          {
            code: "provider.fidelity.google.foreign_reasoning_replay",
            path: `${path}.providerState`,
            relatedPaths: [`${path}.id`],
            feature: "Bedrock signed reasoning replay state",
            fidelity: "unsupported",
            reason: "Gemini cannot interpret or replay Bedrock Converse signed reasoning.",
          },
        ]);
      if (
        replayStateHead?.type === "anthropic.thinking" ||
        replayStateHead?.type === "anthropic.redacted_thinking"
      ) {
        if (substituteReplaySignature) return;
        throw new FidelityError([
          {
            code: "provider.fidelity.google.foreign_reasoning_replay",
            path: `${path}.providerState`,
            relatedPaths: [`${path}.id`],
            feature: "Anthropic signed reasoning replay state",
            fidelity: "unsupported",
            reason:
              "Gemini cannot interpret or replay an Anthropic thinking block echoed through the Responses dialect.",
          },
        ]);
      }
      if (replayStateHead?.type === "xai.reasoning")
        throw new FidelityError([
          {
            code: "provider.fidelity.google.encrypted_reasoning_replay",
            path: `${path}.providerState`,
            relatedPaths: [`${path}.id`],
            feature: "xAI encrypted reasoning replay state",
            fidelity: "unsupported",
            reason: "Gemini cannot interpret or replay xAI encrypted reasoning.",
          },
        ]);
      if (
        replayStateHead?.type === "openai.reasoning" ||
        item.encryptedContent != null
      )
        throw new FidelityError([
          {
            code: "provider.fidelity.google.encrypted_reasoning_replay",
            path:
              item.providerState !== undefined
                ? `${path}.providerState`
                : `${path}.encryptedContent`,
            relatedPaths: [`${path}.id`],
            feature: "OpenAI encrypted reasoning or compaction replay state",
            fidelity: "unsupported",
            reason:
              "Gemini cannot interpret or replay OpenAI encrypted reasoning or compaction state.",
          },
        ]);
      // A summary that only repeats the item's own reasoning text adds nothing, so it is dropped.
      if (item.summary.length > 0 && !summaryRepeatsReasoning(item))
        throw new FidelityError([
          {
            code: "provider.fidelity.google.reasoning_summary_replay",
            path: `${path}.summary`,
            relatedPaths: [`${path}.id`],
            feature: "OpenAI reasoning-summary replay",
            fidelity: "unsupported",
            reason:
              "Gemini cannot replay an OpenAI Responses reasoning-summary item as native history.",
          },
        ]);
      const parts = item.content.map((part, partIndex) => {
        const ownSignature = googleState(
          part,
          `${path}.content[${partIndex}].providerState`,
          path,
        );
        return {
          text: part.text,
          thought: true,
          ...(ownSignature !== undefined
            ? { thoughtSignature: ownSignature }
            : {}),
        };
      });
      append("model", parts, true, item.assistantMessageId);
      return;
    }
    if (item.type === "function_call") {
      if (item.namespace !== undefined || item.caller !== undefined)
        throw new FidelityError([
          {
            path,
            feature: "function call namespace/caller",
            fidelity: "unsupported",
          },
        ]);
      let args: JsonValue;
      try {
        args = json(
          item.arguments === "" ? {} : JSON.parse(item.arguments),
          `${path}.arguments`,
        );
      } catch {
        throw new FidelityError([
          {
            path: `${path}.arguments`,
            feature: "malformed/non-finite function arguments",
            fidelity: "unsupported",
          },
        ]);
      }
      if (typeof args !== "object" || args === null || Array.isArray(args))
        throw new FidelityError([
          {
            path: `${path}.arguments`,
            feature: "non-object function arguments",
            fidelity: "unsupported",
          },
        ]);
      callNames.set(item.callId, item.name);
      if (item.callIdSource === "provider") providerCallIds.add(item.callId);
      const unprovenTurn = !signedTurns.has(item.assistantMessageId);
      const signature =
        googleState(
          item,
          `${path}.providerState`,
          path,
          !substituteReplaySignature && unprovenTurn,
        ) ??
        (substituteReplaySignature && unprovenTurn
          ? GOOGLE_SKIP_THOUGHT_SIGNATURE
          : undefined);
      append(
        "model",
        [
          {
            functionCall: {
              ...(item.callIdSource === "provider" ? { id: item.callId } : {}),
              name: item.name,
              args,
            },
            ...(signature !== undefined ? { thoughtSignature: signature } : {}),
          },
        ],
        true,
        item.assistantMessageId,
      );
      return;
    }
    if (item.type === "custom_tool_call" && customToolsCarried(requestContract)) {
      if (item.namespace !== undefined || item.caller !== undefined)
        throw new FidelityError([
          {
            path,
            feature: "custom tool call metadata",
            fidelity: "unsupported",
          },
        ]);
      callNames.set(item.callId, item.name);
      if (item.callIdSource === "provider") providerCallIds.add(item.callId);
      // Decoding drops a custom call's signature, so an unproven turn replays
      // it behind Gemini's placeholder, or strict refuses it.
      const unprovenTurn = !signedTurns.has(item.assistantMessageId);
      if (unprovenTurn && !substituteReplaySignature)
        throw new FidelityError([
          googleReplayIssue(
            path,
            path,
            "Google requires the original thoughtSignature on replayed model output",
          ),
        ]);
      append(
        "model",
        [
          {
            functionCall: {
              ...(item.callIdSource === "provider" ? { id: item.callId } : {}),
              name: item.name,
              args: { [CUSTOM_TOOL_INPUT]: item.input },
            },
            ...(unprovenTurn
              ? { thoughtSignature: GOOGLE_SKIP_THOUGHT_SIGNATURE }
              : {}),
          },
        ],
        true,
        item.assistantMessageId,
      );
      return;
    }
    if (item.type === "custom_tool_call_output" && customToolsCarried(requestContract)) {
      const name = callNames.get(item.callId);
      if (name === undefined)
        throw new FidelityError([
          {
            path,
            feature: "unresolved custom tool result name",
            fidelity: "unsupported",
          },
        ]);
      if (item.caller !== undefined)
        throw new FidelityError([
          {
            path,
            feature: "custom tool result metadata",
            fidelity: "unsupported",
          },
        ]);
      const output =
        typeof item.output === "string"
          ? item.output
          : item.output
              .map((part, partIndex) => {
                if (part.type !== "input_text")
                  throw new FidelityError([
                    {
                      path: `${path}.output[${partIndex}]`,
                      feature: "non-text custom tool result",
                      fidelity: "unsupported",
                    },
                  ]);
                return part.text;
              })
              .join("");
      append(
        "user",
        [{ functionResponse: { ...(providerCallIds.has(item.callId) ? { id: item.callId } : {}), name, response: { result: output } } }],
        true,
      );
      return;
    }
    if (item.type === "function_call_output") {
      const name = item.name ?? callNames.get(item.callId);
      if (name === undefined)
        throw new FidelityError([
          {
            path,
            feature: "unresolved function result name",
            fidelity: "unsupported",
          },
        ]);
      if (item.namespace !== undefined || item.caller !== undefined)
        throw new FidelityError([
          {
            path,
            feature: "function result metadata",
            fidelity: "unsupported",
          },
        ]);
      // Text after an attachment would be read before it in the response, so
      // that result's parts all follow the response, in order.
      const whole = !hasNativeFunctionResponse(item) && textFollowsAttachment(item.output);
      const parts: unknown[] = [
        {
          functionResponse: {
            ...(responseIdPresent(item, providerCallIds) ? { id: item.callId } : {}),
            name,
            response: (() => {
              const native = item.extensions?.['google.gemini']?.functionResponse;
              if (typeof native === 'object' && native !== null && !Array.isArray(native)) return native;
              const output = typeof item.output === "string" ? item.output
                : whole ? `[tool returned ${item.output.length} content part(s); they follow in order]`
                  : item.output.filter((part) => part.type === "input_text").map((part) => part.type === "input_text" ? part.text : "").join("");
              return item.isError === true ? { error: output } : { result: output };
            })(),
          },
        },
      ];
      if (Array.isArray(item.output)) {
        const attached = item.output.flatMap((part, partIndex) =>
          part.type === "input_text" && !whole ? [] : [{ part, partIndex }],
        );
        parts.push(
          ...withDocumentContext(
            attached.map(({ part }) => part),
            (part, index) =>
              part.type === "input_text"
                ? { text: part.text }
                : binaryPart(part, `${path}.output[${attached[index]!.partIndex}]`),
            (text) => ({ text }),
          ),
        );
      }
      append("user", parts, true);
      return;
    }
    // A built-in tool's Part goes back to Gemini as it came, signature and all,
    // in the model turn it was returned in.
    if (isGeminiServerToolItem(item)) {
      append("model", [item.data], true, item.assistantMessageId);
      return;
    }
    if (item.type === "compaction")
      throw new FidelityError([
        {
          code: "provider.fidelity.google.openai_compaction_state",
          path,
          relatedPaths: [`${path}.id`],
          feature: "OpenAI encrypted compaction state",
          fidelity: "unsupported",
          reason:
            "Gemini cannot interpret or replay OpenAI encrypted compaction state.",
        },
      ]);
    if (item.type === "context_compaction") {
      if (item.encryptedContent !== undefined)
        throw new FidelityError([
          {
            code: "provider.fidelity.google.openai_compaction_state",
            path,
            relatedPaths: [`${path}.id`],
            feature: "OpenAI encrypted context-compaction state",
            fidelity: "unsupported",
            reason:
              "Gemini cannot interpret or replay OpenAI encrypted compaction state.",
          },
        ]);
      return;
    }
    throw new FidelityError([
      { path, feature: item.type, fidelity: "unsupported" },
    ]);
  });
  return {
    ...(systemParts.length > 0
      ? { systemInstruction: { parts: systemParts } }
      : {}),
    contents: contents.map(
      ({ assistantMessageId: _assistantMessageId, ...content }) => content,
    ),
  };
}

// Gemini has no custom tool, so one is sent as a function taking a single
// string. Its calls come back under the same name, which the decoders turn
// back into custom tool calls.
const CUSTOM_TOOL_INPUT = "input";

/** The custom tool names a request declares, for the decoders. */
export function geminiCustomToolNames(
  request: CanonicalResponseRequest,
): ReadonlySet<string> {
  return new Set(
    (request.tools ?? []).flatMap((tool) =>
      tool.type === "custom" ? [tool.name] : [],
    ),
  );
}

function isToolCall(item: OutputItem): boolean {
  return item.type === "function_call" || item.type === "custom_tool_call";
}

/** A declared custom tool's call: the string its single input carries. */
function customToolInput(args: unknown, name: string): string {
  const value =
    typeof args === "object" && args !== null && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : undefined;
  const input = value?.[CUSTOM_TOOL_INPUT];
  if (
    value === undefined ||
    Object.keys(value).length !== 1 ||
    typeof input !== "string"
  )
    throw new TypeError(
      `Gemini custom tool ${name} call args are not a single string`,
    );
  return input;
}

// Only the compiled request contract carries a custom tool; a Group there
// admits the approximation and reports it. Every other caller still gets
// the function-tool refusal.
function customToolsCarried(requestContract: GeminiRequestContract): boolean {
  return requestContract === "google.generate-content.request.v2";
}

function encodeTools(
  tools: readonly ToolDefinition[],
  requestContract: GeminiRequestContract,
): unknown[] {
  const functions = tools.map((tool, index) => {
    if (tool.type === "custom" && customToolsCarried(requestContract))
      return {
        name: tool.name,
        ...(tool.description != null ? { description: tool.description } : {}),
        parametersJsonSchema: {
          type: "object",
          properties: {
            [CUSTOM_TOOL_INPUT]: {
              type: "string",
              ...(tool.format != null
                ? {
                    description: `Input constrained by the caller's custom format: ${JSON.stringify(canonicalJson(tool.format))}`,
                  }
                : {}),
            },
          },
          required: [CUSTOM_TOOL_INPUT],
        },
      };
    if (tool.type !== "function")
      throw new FidelityError([
        {
          code: GOOGLE_FUNCTION_TOOL_CODE,
          path: `$.tools[${index}]`,
          feature: `${tool.type} tool`,
          fidelity: "unsupported",
          reason:
            "Native Gemini GenerateContent can represent declared tools only as functionDeclarations.",
        },
      ]);
    if (
      tool.outputSchema != null ||
      tool.allowedCallers != null ||
      tool.deferLoading != null
    )
      throw new FidelityError([
        {
          path: `$.tools[${index}]`,
          feature: "Responses-only function tool controls",
          fidelity: "unsupported",
        },
      ]);
    return {
      name: tool.name,
      ...(tool.description != null ? { description: tool.description } : {}),
      ...(Object.prototype.hasOwnProperty.call(tool, "parameters")
        ? { [tool.extensions?.['google.gemini']?.functionParametersField === 'parameters' ? 'parameters' : 'parametersJsonSchema']: tool.parameters }
        : {}),
    };
  });
  return functions.length > 0 ? [{ functionDeclarations: functions }] : [];
}

const UNSUPPORTED: readonly (keyof CanonicalResponseRequest)[] = [
  "background",
  "conversation",
  "previousResponseId",
  "prompt",
  "store",
  "truncation",
  "contextManagement",
  "include",
  "metadata",
  "serviceTier",
  "promptCache",
  "modalities",
  "audio",
  "bestOf",
  "echo",
  "suffix",
  "maxToolCalls",
  "logitBias",
  "user",
];

function summaryRepeatsReasoning(item: {
  readonly summary: readonly { readonly text: string }[];
  readonly content: readonly { readonly text: string }[];
}): boolean {
  return (
    item.summary.map((part) => part.text).join("") ===
    item.content.map((part) => part.text).join("")
  );
}

export function analyzeGeminiRequest(
  original: CanonicalResponseRequest,
  profile: ProviderProfile = GEMINI_PROFILE,
  policy: FidelityPolicy = "strict",
  options: GeminiRequestOptions = {},
): ProviderRequestAnalysis {
  const issues: FidelityIssue[] = [];
  const requestContract = requestContractOf(options);
  const request = withGeminiSearch(original, policy, requestContract);
  const contextCompactionMarkerWithoutState =
    Array.isArray(request.input) &&
    request.input.some(
      (item) =>
        item.type === "context_compaction" &&
        item.encryptedContent === undefined,
    );
  let sawConversationItem = false;
  const hasNonLeadingInstruction =
    Array.isArray(request.input) &&
    request.input.some((item) => {
      const isInstruction =
        item.type === "message" &&
        (item.role === "system" || item.role === "developer");
      if (isInstruction) return sawConversationItem;
      if (
        item.type === "context_compaction" &&
        item.encryptedContent === undefined
      )
        return false;
      sawConversationItem = true;
      return false;
    });
  const customTools = customToolsCarried(requestContract);
  const hasFunctionTools =
    request.tools?.some(
      (tool) => tool.type === "function" || (customTools && tool.type === "custom"),
    ) === true;
  const replayedItems: readonly InputItem[] = Array.isArray(request.input)
    ? request.input
    : [];
  const signedTurns = signedAssistantTurns(assistantReplayItems(request), request.model);
  const unsignedReplayedCall =
    policy !== "strict" &&
    replayedItems.some(
      (item) =>
        ((item.type === "function_call" && item.providerState === undefined) ||
          (customTools && item.type === "custom_tool_call")) &&
        !signedTurns.has(item.assistantMessageId),
    );
  const foreignReasoningReplay =
    policy !== "strict" &&
    Array.isArray(request.input) &&
    request.input.some(
      (item) =>
        item.type === "reasoning" &&
        (item.providerState?.[0]?.type === "anthropic.thinking" ||
          item.providerState?.[0]?.type === "anthropic.redacted_thinking"),
    );
  const encryptedReasoningInclude =
    request.include?.length === 1 &&
    request.include[0] === "reasoning.encrypted_content";
  // Gemini's reasoning state is its thought signatures, which the compiled
  // dialects return and keep, so asking for encrypted reasoning loses
  // nothing there: it is disclosed, not refused.
  const signaturesCarryReasoning =
    encryptedReasoningInclude &&
    requestContract === "google.generate-content.request.v2";
  if (signaturesCarryReasoning)
    issues.push({
      code: "provider.google.reasoning_state_in_thought_signatures",
      path: "$.include",
      feature: "encrypted reasoning request",
      fidelity: "native",
      reason:
        "Gemini returns no encrypted reasoning item; its reasoning state travels as thought signatures, which the response and the continuation ledger keep. A thought with no state of its own carries the empty no-replay-state marker, so a stateless client can pass it back.",
    });
  for (const key of UNSUPPORTED)
    if (
      request[key] != null &&
      !(key === "store" && request.store === false) &&
      !(key === "include" && signaturesCarryReasoning) &&
      !(key === "truncation" && request.truncation === "disabled")
    )
      issues.push({
        ...(key === "promptCache"
          ? {
              code: "provider.degradation.google.prompt_cache_hint_omitted" as const,
            }
          : key === "include" && encryptedReasoningInclude
            ? {
                code: "provider.degradation.google.reasoning_encrypted_content_omitted" as const,
              }
            : key === "metadata"
              ? {
                  code: "provider.degradation.google.request_metadata_omitted" as const,
                }
              : key === "contextManagement"
                ? {
                    code: "provider.degradation.google.context_management_noop" as const,
                  }
                : {}),
        path: `$.${key}`,
        feature: key,
        fidelity: "unsupported",
      });
  if (request.parallelToolCalls === false && hasFunctionTools)
    issues.push({
      code: "provider.degradation.google.parallel_tool_calls_serialized",
      path: "$.parallelToolCalls",
      feature: "parallel tool control",
      fidelity: "unsupported",
    });
  if (request.streamOptions?.includeObfuscation != null)
    issues.push({
      path: "$.streamOptions.includeObfuscation",
      feature: "stream obfuscation",
      fidelity: "unsupported",
    });
  if (
    request.text?.verbosity != null ||
    (request.text?.format !== undefined &&
      request.text.format !== null &&
      !["text", "json_object", "json_schema"].includes(
        request.text.format.type,
      ))
  )
    issues.push({
      path: "$.text",
      feature: "text format/verbosity",
      fidelity: "unsupported",
    });
  if (request.reasoning?.summary != null)
    issues.push({
      ...(request.reasoning.summary === "auto"
        ? {
            code: "provider.degradation.google.reasoning_summary_omitted" as const,
          }
        : {}),
      path: "$.reasoning.summary",
      feature: "reasoning summary",
      fidelity: "unsupported",
    });
  if (request.reasoning?.context != null)
    issues.push({
      path: "$.reasoning.context",
      feature: "reasoning context",
      fidelity: "unsupported",
    });
  if (request.reasoning?.mode != null)
    issues.push({
      code: request.reasoning.mode === "adaptive" && request.reasoning.budgetTokens == null
        ? "provider.degradation.google.reasoning_control_omitted"
        : "provider.fidelity.google.reasoning_mode",
      path: "$.reasoning.mode",
      feature: "Anthropic reasoning mode",
      fidelity: "unsupported",
      reason: "Gemini has no exact carrier for Anthropic manual/adaptive mode.",
    });
  if (request.reasoning?.display !== undefined)
    issues.push({
      code: request.reasoning.display === "omitted"
        ? "provider.degradation.google.reasoning_display_noop"
        : "provider.degradation.google.reasoning_display_omitted",
      path: "$.reasoning.display",
      feature: "Anthropic reasoning display policy",
      fidelity: "unsupported",
      reason:
        "Gemini has no exact carrier for Anthropic reasoning display policy.",
    });
  if (
    request.reasoning?.includeThoughts !== undefined &&
    requestContract === "google.generate-content.request.v1"
  )
    issues.push({
      path: "$.reasoning.includeThoughts",
      feature: "caller-controlled thought inclusion",
      fidelity: "unsupported",
      reason:
        "The v1 Google request contract reserves includeThoughts for its code-owned legacy behavior.",
    });
  const thinkingLevels = geminiThinkingLevels(request.model, options);
  if (request.reasoning?.effort === "none")
    issues.push({
      code: "provider.fidelity.google.reasoning_effort_none_approximated",
      path: "$.reasoning.effort",
      feature: "thinking turned off by name",
      fidelity: "lossy_transform",
      reason:
        thinkingLevels === undefined
          ? "This Gemini model has no reviewed thinking levels, so it keeps its own default instead."
          : "This Gemini model has no off switch for thinking, so the request buys the lowest thinking level the catalogue reviews for it.",
    });
  else if (
    typeof request.reasoning?.effort === "string" &&
    thinkingLevels !== undefined &&
    !thinkingLevels.includes(request.reasoning.effort)
  )
    issues.push({
      code: "provider.reasoning_effort.unsupported",
      path: "$.reasoning.effort",
      feature: "reasoning effort",
      fidelity: "unsupported",
      reason: `The catalogue reviews only these thinking levels for this Gemini model: ${thinkingLevels.join(", ")}.`,
      providerProfileId: profile.id,
    });
  if (contextCompactionMarkerWithoutState)
    issues.push({
      code: "provider.degradation.google.context_compaction_marker_omitted",
      path: "$.input",
      feature: "Codex context-compaction marker without encrypted state",
      fidelity: "unsupported",
      reason:
        "Gemini has no native history item for a state-free Codex compaction checkpoint.",
    });
  if (foreignReasoningReplay)
    issues.push({
      code: "provider.degradation.google.foreign_reasoning_state_dropped",
      path: "$.input",
      feature: "echoed Anthropic signed reasoning item",
      fidelity: "unsupported",
      reason:
        "Gemini has no native history item for another provider's signed reasoning block, so best-effort routing omits it.",
    });
  if (unsignedReplayedCall)
    issues.push({
      code: "provider.degradation.google.thought_signature_substituted",
      path: "$.input",
      feature: "replayed function call without its thought signature",
      fidelity: "unsupported",
      reason:
        "Gemini admits a replayed call without its thought signature only behind its documented validator placeholder. The router has none to send: a custom tool call's signature is dropped when the call is decoded, and a function call's is no longer held once the conversation before it changed.",
    });
  if (hasNonLeadingInstruction)
    issues.push({
      code: "provider.degradation.google.non_leading_instruction_hoisted",
      path: "$.input",
      feature: "non-leading system or developer instruction",
      fidelity: "unsupported",
      reason:
        "Gemini accepts instructions only in systemInstruction, so preserving the instruction requires hoisting it ahead of conversation history.",
    });
  if (
    request.reasoning?.effort != null &&
    request.reasoning.budgetTokens != null
  )
    issues.push({
      path: "$.reasoning",
      feature: "simultaneous thinking level and token budget",
      fidelity: "unsupported",
    });
  if (
    request.providerOptions?.openai !== undefined ||
    hasOtherAnthropicOptions(request) ||
    Object.keys(request.providerOptions?.other ?? {}).some((key) => key !== "google")
  )
    issues.push({
      path: "$.providerOptions",
      feature: "provider options for another dialect",
      fidelity: "unsupported",
    });
  if (hasForeignAnthropicBetas(request))
    issues.push(
      foreignAnthropicBetaIssue(
        "provider.degradation.google.public_beta_omitted",
        "Gemini GenerateContent",
      ),
    );
  const cacheBreakpoints = hasForeignCacheBreakpoints(request);
  if (cacheBreakpoints)
    issues.push(
      foreignCacheBreakpointIssue(
        "provider.degradation.google.cache_control_omitted",
        "Gemini GenerateContent",
      ),
    );
  try {
    encodeContents(request, policy, requestContract);
  } catch (error) {
    if (error instanceof FidelityError) issues.push(...error.issues);
    else throw error;
  }
  try {
    if (request.tools != null) encodeTools(request.tools, requestContract);
  } catch (error) {
    if (error instanceof FidelityError) issues.push(...error.issues);
    else throw error;
  }
  if (
    request.toolChoice != null &&
    typeof request.toolChoice === "object" &&
    request.toolChoice.type === "allowed_tools" &&
    geminiAllowedFunctionNames(request.toolChoice) === undefined
  )
    issues.push({
      path: "$.toolChoice",
      feature: "allowed tools other than required functions",
      fidelity: "unsupported",
      reason: "Gemini limits only a forced (ANY) call to a list of functions",
    });
  if (
    !hasFunctionTools &&
    (request.toolChoice === "required" ||
      (request.toolChoice != null &&
        typeof request.toolChoice === "object" &&
        (request.toolChoice.type === "function" ||
          request.toolChoice.type === "allowed_tools" ||
          (customTools && request.toolChoice.type === "custom"))))
  )
    issues.push({
      path: "$.toolChoice",
      feature: "tool choice without a function declaration",
      fidelity: "unsupported",
    });
  const claimedFields = new Set(["contents"]);
  if (
    Array.isArray(request.instructions) ||
    (typeof request.instructions === "string" && request.instructions !== "") ||
    (Array.isArray(request.input) && request.input.some(geminiSystemItem))
  )
    claimedFields.add("systemInstruction");
  if (
    [
      request.temperature,
      request.topP,
      request.topK,
      request.maxOutputTokens,
      request.stop,
      request.candidateCount,
      request.frequencyPenalty,
      request.presencePenalty,
      request.seed,
      request.logprobs,
      request.reasoning?.budgetTokens,
      request.reasoning?.effort,
      request.text?.format,
    ].some((value) => value != null)
  )
    claimedFields.add("generationConfig");
  if (request.tools != null && request.tools.length > 0)
    claimedFields.add("tools");
  if (request.toolChoice != null && hasFunctionTools)
    claimedFields.add("toolConfig");
  if (request.providerOptions?.google?.safetySettings != null)
    claimedFields.add("safetySettings");
  if (request.providerOptions?.google?.cachedContent != null)
    claimedFields.add("cachedContent");
  const features = new Set<ProviderRequestFeature>();
  if (request.parallelToolCalls === false && hasFunctionTools)
    features.add("tool_calls.parallel_disabled");
  if (request.reasoning?.budgetTokens != null) features.add("reasoning.manual");
  if (request.metadata != null) features.add("request.metadata");
  if (request.contextManagement != null) features.add("request.context_management");
  for (const feature of foreignAnthropicBetaFeature(request)) features.add(feature);
  for (const feature of foreignCacheBreakpointFeature(cacheBreakpoints)) features.add(feature);
  // A named budget is an instruction, not a hint, so it stays fail-closed.
  if (request.reasoning?.mode === "adaptive" && request.reasoning.budgetTokens == null) {
    features.add("reasoning.cross_dialect_adaptive");
  }
  if (request.reasoning?.display !== undefined) {
    features.add(
      request.reasoning.display === "omitted"
        ? "reasoning.display_omitted"
        : "reasoning.display",
    );
  }
  if (request.promptCache != null) features.add("prompt_cache.transport_hint");
  if (encryptedReasoningInclude && !signaturesCarryReasoning)
    features.add("responses.reasoning_encrypted_content");
  if (request.reasoning?.summary === "auto")
    features.add("reasoning.summary.auto");
  if (contextCompactionMarkerWithoutState)
    features.add("responses.context_compaction_marker");
  if (hasNonLeadingInstruction)
    features.add("responses.non_leading_instruction");
  if (unsignedReplayedCall) features.add("responses.unsigned_replayed_call");
  if (foreignReasoningReplay) features.add("responses.foreign_reasoning_replay");
  for (const feature of documentCitationFeatures(request)) features.add(feature);
  issues.push(...refusedControlIssues(request, profile, options));
  issues.push(...originalImageDetailIssues(request, "Gemini"));
  // Gemini reads no provider's file IDs, and a provider file URL is not a
  // Gemini file URI.
  issues.push(...foreignFileReferenceIssues(request, profile.provider, "Gemini"));
  issues.push(
    ...unsupportedPdfDetailIssues(request, "Gemini"),
    ...omittedFileNameIssues(
      request,
      "provider.google.file_name_omitted",
      "Gemini file parts have no name field",
      () => true,
    ),
    ...documentContextIssues(
      request,
      "provider.google.document_context_inlined",
      "Gemini",
    ),
    ...wholeToolResultIssues(request),
    ...documentCitationIssues(
      request,
      "provider.degradation.google.document_citations_omitted",
      "Gemini",
    ),
    ...replayedCitationIssues(
      request,
      "provider.google.replayed_citations_omitted",
      "Gemini",
    ),
  );
  const report = mergeFidelityReports(
    fidelityReport(issues),
    analyzeFunctionInputSchemas(
      profile,
      (request.tools ?? []).flatMap((tool, index) =>
        tool.type === "function"
          ? [{ tool, path: `$.tools[${index}].parameters` }]
          : [],
      ),
    ),
    analyzeReasoningEffort(request, profile),
    evaluateProviderConstraints(profile, features),
  );
  const degraded = applyProviderDegradations(
    profile,
    features,
    report.issues,
    policy,
  );
  if (
    degraded.degradations.some(
      (entry) =>
        entry.code ===
        "provider.degradation.google.parallel_tool_calls_serialized",
    )
  )
    claimedFields.add("systemInstruction");
  const canonicalConfig = canonicalGenerationConfigKeys(request);
  const extensionIssues = [
    ...Object.keys(
      options.passthroughWins === true ? {} : request.extensions?.["google.gemini"] ?? {},
    ).flatMap((key): FidelityIssue[] =>
      claimedFields.has(key)
        ? [
            {
              path: `$.extensions.google.gemini.${key}`,
              feature: "canonical field override",
              fidelity: "unsupported",
            },
          ]
        : [],
    ),
    ...Object.keys(request.extensions?.[GEMINI_GENERATION_CONFIG_EXTENSION] ?? {})
      .filter((field) => canonicalConfig.has(field))
      .map((field): FidelityIssue => ({
        path: `$.extensions["${GEMINI_GENERATION_CONFIG_EXTENSION}"].${field}`,
        feature: "canonical field override",
        fidelity: "unsupported",
      })),
    // Built-in tools are added to the declared functions, never in place of them.
    ...(() => {
      const builtIns = request.extensions?.[GEMINI_BUILT_IN_TOOLS_EXTENSION];
      const problem = builtIns === undefined ? undefined : builtInBagProblem(builtIns);
      return problem === undefined ? [] : [{
        path: `$.extensions["${GEMINI_BUILT_IN_TOOLS_EXTENSION}"]${problem.at}`,
        feature: "Gemini built-in tool",
        fidelity: "unsupported" as const,
        reason: problem.reason,
      }];
    })(),
  ];
  return {
    ...mergeFidelityReports(degraded, fidelityReport(extensionIssues)),
    features,
  };
}

/**
 * The request extension holding Gemini `generationConfig` fields with no
 * canonical home, which the Gemini encoder merges field by field into the
 * generationConfig it writes. Unlike the `google.gemini` passthrough, it is
 * never spread onto the request body.
 */
export const GEMINI_GENERATION_CONFIG_EXTENSION = "google.gemini.generation-config";

/** The function names a required `allowed_tools` choice limits Gemini's ANY mode to. */
function geminiAllowedFunctionNames(
  choice: Extract<NonNullable<CanonicalResponseRequest["toolChoice"]>, { type: "allowed_tools" }>,
): string[] | undefined {
  if (choice.mode !== "required" || choice.tools.length === 0) return undefined;
  const names = choice.tools.map((tool) => (tool.type === "function" ? tool.name : undefined));
  return names.every((name): name is string => name !== undefined) ? names : undefined;
}

/** The Gemini `generationConfig` fields the canonical request itself writes. */
function canonicalGenerationConfigKeys(request: CanonicalResponseRequest): ReadonlySet<string> {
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

export function encodeGeminiRequest(
  original: CanonicalResponseRequest,
  context: ProviderEgressContext,
  options: GeminiRequestOptions = {},
): GeminiGenerateContentBody {
  const profile = context.profile;
  const report = analyzeGeminiRequest(
    original,
    profile,
    context.fidelity.policy,
    options,
  );
  if (report.fidelity === "unsupported") throw new FidelityError(report.issues);
  const request = withGeminiSearch(original, context.fidelity.policy, requestContractOf(options));
  const content = encodeContents(
    request,
    context.fidelity.policy,
    requestContractOf(options),
  );
  const serializeToolCalls = report.degradations.some(
    (degradation) =>
      degradation.code ===
      "provider.degradation.google.parallel_tool_calls_serialized",
  );
  const existingSystemInstruction = content.systemInstruction as
    { readonly parts?: readonly unknown[] } | undefined;
  const systemInstruction = serializeToolCalls
    ? {
        parts: [
          ...(existingSystemInstruction?.parts ?? []),
          { text: GOOGLE_SERIAL_TOOL_INSTRUCTION },
        ],
      }
    : content.systemInstruction;
  const requestContract = requestContractOf(options);
  // The v1 contract spells a level in capitals; v2 sends the effort's own name.
  const level = (effort: string | number) =>
    requestContract === "google.generate-content.request.v2" || typeof effort === "number"
      ? effort
      : effort.toUpperCase();
  const disabledThinking = request.reasoning?.budgetTokens == null && request.reasoning?.effort === "none";
  // No reviewed Gemini model can turn thinking off, so `none` buys its lowest
  // reviewed level without thoughts, and an unreviewed id keeps its default.
  const lowestLevel = disabledThinking ? geminiThinkingLevels(request.model, options)?.[0] : undefined;
  const explicitThinking = request.reasoning?.budgetTokens != null
    ? { thinkingBudget: request.reasoning.budgetTokens }
    : disabledThinking
      ? lowestLevel === undefined ? undefined : { thinkingLevel: level(lowestLevel), includeThoughts: false }
      : request.reasoning?.effort != null
        ? { thinkingLevel: level(request.reasoning.effort) }
        : undefined;
  const thinkingConfig = explicitThinking === undefined && request.reasoning?.includeThoughts === undefined
    ? undefined
    : {
        ...(explicitThinking ?? {}),
        ...(requestContract === "google.generate-content.request.v1"
          ? explicitThinking === undefined || disabledThinking
            ? {}
            : { includeThoughts: true }
          : request.reasoning?.includeThoughts === undefined
            ? {}
            : { includeThoughts: request.reasoning.includeThoughts }),
      };
  const generationConfig: Record<string, unknown> = {
    ...(request.temperature != null
      ? { temperature: request.temperature }
      : {}),
    ...(request.topP != null ? { topP: request.topP } : {}),
    ...(request.topK != null ? { topK: request.topK } : {}),
    ...(request.maxOutputTokens != null
      ? { maxOutputTokens: request.maxOutputTokens }
      : {}),
    ...(request.stop != null
      ? {
          stopSequences:
            typeof request.stop === "string" ? [request.stop] : request.stop,
        }
      : {}),
    ...(request.candidateCount != null
      ? { candidateCount: request.candidateCount }
      : {}),
    ...(request.frequencyPenalty != null
      ? { frequencyPenalty: request.frequencyPenalty }
      : {}),
    ...(request.presencePenalty != null
      ? { presencePenalty: request.presencePenalty }
      : {}),
    ...(request.seed != null ? { seed: request.seed } : {}),
    ...(request.logprobs != null
      ? {
          responseLogprobs: request.logprobs.enabled,
          ...(request.logprobs.topLogprobs != null
            ? { logprobs: request.logprobs.topLogprobs }
            : {}),
        }
      : {}),
    ...(thinkingConfig === undefined ? {} : { thinkingConfig }),
  };
  if (request.text?.format?.type === "json_object")
    generationConfig["responseMimeType"] = "application/json";
  else if (request.text?.format?.type === "json_schema") {
    generationConfig["responseMimeType"] = "application/json";
    generationConfig["responseJsonSchema"] = request.text.format.schema;
  }
  const encodedTools =
    request.tools == null
      ? undefined
      : encodeTools(request.tools, requestContractOf(options));
  const hasFunctionTools =
    encodedTools !== undefined && encodedTools.length > 0;
  const toolConfig =
    request.toolChoice == null || !hasFunctionTools
      ? undefined
      : {
          functionCallingConfig:
            typeof request.toolChoice === "string"
              ? {
                  mode:
                    request.toolChoice === "required"
                      ? "ANY"
                      : request.toolChoice.toUpperCase(),
                }
              : (request.toolChoice.type === "function" ||
                    (customToolsCarried(requestContractOf(options)) &&
                      request.toolChoice.type === "custom")) &&
                  request.toolChoice.name !== undefined
                ? {
                    mode: "ANY",
                    allowedFunctionNames: [request.toolChoice.name],
                  }
                : request.toolChoice.type === "allowed_tools" &&
                    geminiAllowedFunctionNames(request.toolChoice) !== undefined
                  ? {
                      mode: "ANY",
                      allowedFunctionNames: geminiAllowedFunctionNames(request.toolChoice),
                    }
                : (() => {
                    throw new FidelityError([
                      {
                        path: "$.toolChoice",
                        feature: request.toolChoice?.type ?? "unknown",
                        fidelity: "unsupported",
                      },
                    ]);
                  })(),
        };
  const google = request.providerOptions?.google;
  const result: Record<string, unknown> = {
    ...content,
    ...(systemInstruction !== undefined ? { systemInstruction } : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
    ...(hasFunctionTools ? { tools: encodedTools } : {}),
    ...(toolConfig !== undefined ? { toolConfig } : {}),
    ...(google?.safetySettings != null
      ? { safetySettings: google.safetySettings }
      : {}),
    ...(google?.cachedContent != null
      ? { cachedContent: google.cachedContent }
      : {}),
  };
  // Provider-native top-level knobs with no canonical home ride the residual
  // `other.google` lane, then the `google.gemini` extension, each
  // shallow-merged onto the wire body. Only the Chat lane lets one replace a
  // field written before it; everywhere else that collision is refused.
  for (const { location, namespace, values } of geminiPassthroughBags(request)) {
    for (const key of Object.keys(values))
      if (key in result && options.passthroughWins !== true)
        throw new FidelityError([
          {
            path: `$.${location}.${namespace}.${key}`,
            feature: "canonical field override",
            fidelity: "unsupported",
          },
        ]);
    Object.assign(result, values);
  }
  // Gemini `generationConfig` fields with no canonical home, as the public
  // GenerateContent decoder writes an OpenAPI `responseSchema` or a media
  // resolution, fill in the generationConfig written above; a field already
  // there is refused rather than overwritten.
  const extras = request.extensions?.[GEMINI_GENERATION_CONFIG_EXTENSION];
  if (extras !== undefined) {
    const merged: Record<string, unknown> = { ...(result["generationConfig"] as Record<string, unknown> | undefined) };
    for (const [key, value] of Object.entries(extras)) {
      if (key in merged)
        throw new FidelityError([
          {
            path: `$.extensions["${GEMINI_GENERATION_CONFIG_EXTENSION}"].${key}`,
            feature: "canonical field override",
            fidelity: "unsupported",
          },
        ]);
      merged[key] = value;
    }
    result["generationConfig"] = merged;
  }
  // Built-in tools join the declared functions in `tools`, and their
  // `toolConfig` fields sit beside the function-calling mode the canonical
  // choice writes, which they may not restate.
  const builtIns = request.extensions?.[GEMINI_BUILT_IN_TOOLS_EXTENSION];
  if (builtIns !== undefined) {
    const problem = builtInBagProblem(builtIns);
    if (problem !== undefined)
      throw new FidelityError([
        { path: `$.extensions["${GEMINI_BUILT_IN_TOOLS_EXTENSION}"]${problem.at}`, feature: "Gemini built-in tool", fidelity: "unsupported", reason: problem.reason },
      ]);
    if (Array.isArray(builtIns["tools"]))
      result["tools"] = [...((result["tools"] as unknown[] | undefined) ?? []), ...builtIns["tools"]];
    const config = builtIns["toolConfig"];
    if (typeof config === "object" && config !== null && !Array.isArray(config)) {
      const merged: Record<string, unknown> = { ...(result["toolConfig"] as Record<string, unknown> | undefined) };
      for (const [key, value] of Object.entries(config)) {
        if (key in merged)
          throw new FidelityError([
            {
              path: `$.extensions["${GEMINI_BUILT_IN_TOOLS_EXTENSION}"].toolConfig.${key}`,
              feature: "canonical field override",
              fidelity: "unsupported",
            },
          ]);
        merged[key] = value;
      }
      result["toolConfig"] = merged;
    }
  }
  return result;
}

function signature(
  raw: Record<string, unknown>,
): readonly [GoogleThoughtSignatureReplayState] | undefined {
  return typeof raw["thoughtSignature"] === "string" &&
    raw["thoughtSignature"] !== ""
    ? [
        {
          type: "google.thought_signature",
          signature: raw["thoughtSignature"],
          encoding: "base64",
        },
      ]
    : undefined;
}
function modality(mimeType: string): "image" | "audio" | "video" | "file" {
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("audio/")) return "audio";
  if (mimeType.startsWith("video/")) return "video";
  return "file";
}
const GEMINI_FILTERED_FINISH_REASONS: ReadonlySet<string> = new Set([
  "SAFETY", "RECITATION", "LANGUAGE", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII",
  "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION",
]);
// Gemini ended the turn without a usable answer; none of these is a stop.
const GEMINI_FAILED_FINISH_REASONS: ReadonlySet<string> = new Set([
  "MALFORMED_FUNCTION_CALL", "FINISH_REASON_UNSPECIFIED", "OTHER", "UNEXPECTED_TOOL_CALL",
  "TOO_MANY_TOOL_CALLS", "MISSING_THOUGHT_SIGNATURE", "MALFORMED_RESPONSE", "ESCALATION",
  "NO_IMAGE", "IMAGE_OTHER",
]);
function termination(native: unknown, hasCalls: boolean): Termination {
  const nativeReason = typeof native === "string" ? native : null;
  const reason =
    nativeReason === null
      ? "unknown"
      : nativeReason === "MAX_TOKENS"
        ? "length"
        : nativeReason === "STOP"
          ? hasCalls
            ? "tool_calls"
            : "stop"
          : GEMINI_FILTERED_FINISH_REASONS.has(nativeReason)
            ? "content_filter"
            : GEMINI_FAILED_FINISH_REASONS.has(nativeReason)
              ? "error"
              : "unknown";
  return { reason, ...(nativeReason !== null ? { nativeReason } : {}) };
}
const GEMINI_USAGE_FIELDS = [
  "promptTokenCount", "toolUsePromptTokenCount", "cachedContentTokenCount",
  "candidatesTokenCount", "thoughtsTokenCount", "totalTokenCount",
  "cacheTokensDetails", "candidatesTokensDetails", "promptTokensDetails",
  "toolUsePromptTokensDetails", "trafficType", "serviceTier",
] as const;

function nativeUsageMetadata(raw: unknown, path: string): JsonObject | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new TypeError(`${path} must be an object when present`);
  const value = raw as Record<string, unknown>;
  const unsupported = Object.keys(value).find((key) => !GEMINI_USAGE_FIELDS.includes(key as typeof GEMINI_USAGE_FIELDS[number]));
  if (unsupported !== undefined) throw new TypeError(`${path}.${unsupported} is not a recognized Gemini usage field`);
  const snapshot: Record<string, JsonValue> = {};
  for (const key of GEMINI_USAGE_FIELDS) {
    const field = value[key];
    if (field === undefined) continue;
    if (key.endsWith("Count")) {
      if (typeof field !== "number" || !Number.isInteger(field) || field < 0) throw new TypeError(`${path}.${key} must be a non-negative integer`);
    } else if (key === "trafficType" || key === "serviceTier") {
      if (typeof field !== "string" || field === "") throw new TypeError(`${path}.${key} must be a non-empty string`);
    } else if (!Array.isArray(field)) {
      throw new TypeError(`${path}.${key} must be an array`);
    }
    snapshot[key] = json(field, `${path}.${key}`);
  }
  return snapshot;
}

function usage(raw: unknown, profile: ProviderProfile): { readonly canonical?: Usage; readonly native: JsonObject } | undefined {
  const native = nativeUsageMetadata(raw, "$.usageMetadata");
  if (native === undefined) return undefined;
  const prompt = finite(native["promptTokenCount"]);
  const toolUse = finite(native["toolUsePromptTokenCount"]);
  const candidates = finite(native["candidatesTokenCount"]);
  const thoughts = finite(native["thoughtsTokenCount"]);
  const total = finite(native["totalTokenCount"]);
  let inputTokens = prompt === undefined ? undefined : prompt + (toolUse ?? 0);
  let outputTokens = candidates === undefined ? undefined : candidates + (thoughts ?? 0);
  if (total !== undefined) {
    const knownSubset = (prompt ?? 0) + (toolUse ?? 0) + (candidates ?? 0) + (thoughts ?? 0);
    if (total < knownSubset)
      throw new TypeError("$.usageMetadata.totalTokenCount is below known Gemini token counts");
    if (inputTokens !== undefined && outputTokens !== undefined) {
      if (total !== inputTokens + outputTokens)
        throw new TypeError("$.usageMetadata.totalTokenCount is inconsistent with known Gemini token counts");
    } else if (inputTokens !== undefined) {
      outputTokens = total - inputTokens;
    } else if (outputTokens !== undefined) {
      inputTokens = total - outputTokens;
    } else if (total === (toolUse ?? 0) + (thoughts ?? 0)) {
      inputTokens = toolUse ?? 0;
      outputTokens = thoughts ?? 0;
    }
    if ((inputTokens !== undefined && inputTokens < 0) || (outputTokens !== undefined && outputTokens < 0))
      throw new TypeError("$.usageMetadata.totalTokenCount is below known Gemini token counts");
  }
  if (inputTokens === undefined || outputTokens === undefined) return { native };
  const canonical = normalizeProviderUsage(
    {
      inputTokens, outputTokens: outputTokens - (thoughts ?? 0),
      ...(total === undefined ? {} : { totalTokens: total }),
      cachedTokens: finite(native["cachedContentTokenCount"]), toolUseTokens: finite(native["toolUsePromptTokenCount"]),
      reasoningTokens: finite(native["thoughtsTokenCount"]),
    },
    profile,
  );
  return { canonical, native };
}

function modelStatus(raw: unknown, path: string): JsonObject | undefined {
  if (raw === undefined) return undefined;
  const status = object(raw, path);
  const unsupported = Object.keys(status).find((key) => !["modelStage", "message", "retirementTime"].includes(key));
  if (unsupported !== undefined) throw new TypeError(`${path}.${unsupported} is not a recognized Gemini modelStatus field`);
  for (const key of ["modelStage", "message", "retirementTime"]) if (status[key] !== undefined && typeof status[key] !== "string") throw new TypeError(`${path}.${key} must be a string`);
  return json(status, path) as JsonObject;
}

// Candidate fields are vendor response fidelity data, rather than canonical
// execution semantics. Keep the reviewed native fields in the codec-owned
// extension so a GenerateContent response can be replayed without inventing a
// broader cross-provider representation. New fields must be classified here;
// silently dropping them would turn an otherwise successful response lossy.
const GEMINI_CANDIDATE_FIELDS = [
  "index", "content", "finishReason", "safetyRatings", "citationMetadata",
  "finishMessage", "groundingMetadata", "urlContextMetadata", "avgLogprobs",
  "logprobsResult", "tokenCount",
] as const;
const GEMINI_CANDIDATE_METADATA_FIELDS = [
  "safetyRatings", "citationMetadata", "finishMessage", "groundingMetadata", "urlContextMetadata",
  "avgLogprobs", "logprobsResult", "tokenCount",
] as const;

function candidateMetadata(candidate: Record<string, unknown>, path: string): JsonObject {
  const metadata: Record<string, JsonValue> = {};
  for (const key of GEMINI_CANDIDATE_METADATA_FIELDS) {
    const value = candidate[key];
    if (value === undefined) continue;
    const field = `${path}.${key}`;
    if (value !== null) {
      if (key === "finishMessage") {
        if (typeof value !== "string") throw new TypeError(`${field} must be a string`);
      } else if (key === "avgLogprobs" || key === "tokenCount") {
        if (finite(value) === undefined) throw new TypeError(`${field} must be a number`);
      } else if (key === "safetyRatings") {
        if (!Array.isArray(value)) throw new TypeError(`${field} must be an array`);
        value.forEach((rating, index) => object(rating, `${field}[${index}]`));
      } else {
        object(value, field);
      }
    }
    metadata[key] = json(value, field);
  }
  return metadata;
}

// An answer cut off at the output limit carries an opaque token that resumes
// it through a request field the gateway never sends, so no caller can use it:
// it is read and left out, not kept as candidate metadata.
const GEMINI_UNUSABLE_CANDIDATE_FIELDS = ["continuationToken"] as const;

function assertKnownCandidateFields(candidate: Record<string, unknown>): void {
  const unsupported = Object.keys(candidate).find((key) => !GEMINI_CANDIDATE_FIELDS.includes(key as typeof GEMINI_CANDIDATE_FIELDS[number])
    && !GEMINI_UNUSABLE_CANDIDATE_FIELDS.includes(key as typeof GEMINI_UNUSABLE_CANDIDATE_FIELDS[number]));
  if (unsupported !== undefined) throw new TypeError(`Gemini candidate field ${unsupported} is not supported`);
  const token = candidate["continuationToken"];
  if (token !== undefined && token !== null && typeof token !== "string") throw new TypeError("Gemini candidate continuationToken must be a string");
}

function candidateParts(candidate: Record<string, unknown>, path: string): unknown[] {
  const raw = candidate["content"];
  if (raw === undefined) return [];
  const parts = object(raw, `${path}.content`)["parts"];
  if (parts === undefined) return [];
  if (!Array.isArray(parts)) throw new TypeError(`${path}.content.parts: expected array`);
  return parts;
}

function classifyGeminiPart(part: Record<string, unknown>, path: string): "text" | "functionCall" | "inlineData" | "fileData" | GeminiServerToolPart {
  const payloads = ["text", "functionCall", "inlineData", "fileData", "functionResponse", "executableCode", "codeExecutionResult", "toolCall", "toolResponse"]
    .filter((key) => part[key] !== undefined);
  if (payloads.length !== 1 || !["text", "functionCall", "inlineData", "fileData", ...GEMINI_SERVER_TOOL_PARTS].includes(payloads[0]!)) throw new TypeError(`${path} has an unsupported or mixed Gemini payload`);
  const kind = serverToolPartKind(part);
  if (kind !== undefined) {
    const problem = serverToolPartProblem(kind, part);
    if (problem !== undefined) throw new TypeError(`${path}${problem.at}: ${problem.reason}`);
    return kind;
  }
  const payload = payloads[0]! as "text" | "functionCall" | "inlineData" | "fileData";
  const allowed = payload === "text" ? ["text", "thought", "thoughtSignature"] : payload === "functionCall" ? ["functionCall", "thoughtSignature"] : [payload];
  const sidecar = Object.keys(part).find((key) => part[key] !== undefined && !allowed.includes(key));
  if (sidecar !== undefined) throw new TypeError(`${path}.${sidecar} is not supported with ${payload}`);
  if (payload === "text" && typeof part.text !== "string") throw new TypeError(`${path}.text must be a string`);
  if (part.thought !== undefined && typeof part.thought !== "boolean") throw new TypeError(`${path}.thought must be a boolean`);
  // A signature the decoder cannot replay must not be dropped silently.
  if (part.thoughtSignature !== undefined && (typeof part.thoughtSignature !== "string" || part.thoughtSignature === ""))
    throw new TypeError(`${path}.thoughtSignature must be a non-empty string`);
  if (payload === "functionCall") assertGeminiFunctionCall(part.functionCall, `${path}.functionCall`);
  return payload;
}

/**
 * The first problem with a request's built-in tools extension, as a path
 * under it and a reason. Each Tool entry names exactly one built-in tool, at
 * most once, and the `toolConfig` holds only the fields those tools read.
 */
function builtInBagProblem(values: Readonly<Record<string, unknown>>): { readonly at: string; readonly reason: string } | undefined {
  const stray = Object.keys(values).find((key) => key !== "tools" && key !== "toolConfig");
  if (stray !== undefined) return { at: `.${stray}`, reason: "is not a built-in tool field" };
  const tools = values["tools"];
  if (tools !== undefined) {
    if (!Array.isArray(tools)) return { at: ".tools", reason: "expected an array" };
    const seen = new Set<string>();
    for (const [index, tool] of tools.entries()) {
      if (typeof tool !== "object" || tool === null || Array.isArray(tool)) return { at: `.tools[${index}]`, reason: "expected an object" };
      const keys = Object.keys(tool);
      const name = keys[0] as GeminiBuiltInTool | undefined;
      if (keys.length !== 1 || name === undefined || !(GEMINI_BUILT_IN_TOOLS as readonly string[]).includes(name))
        return { at: `.tools[${index}]`, reason: `expected exactly one of ${GEMINI_BUILT_IN_TOOLS.join(", ")}` };
      if (seen.has(name)) return { at: `.tools[${index}].${name}`, reason: "names a built-in tool twice" };
      seen.add(name);
      const problem = builtInToolProblem(name, (tool as JsonObject)[name]);
      if (problem !== undefined) return { at: `.tools[${index}].${name}${problem.at}`, reason: problem.reason };
    }
  }
  const config = values["toolConfig"];
  if (config !== undefined) {
    if (typeof config !== "object" || config === null || Array.isArray(config)) return { at: ".toolConfig", reason: "expected an object" };
    for (const [key, value] of Object.entries(config)) {
      if (key === "retrievalConfig") {
        const problem = retrievalConfigProblem(value);
        if (problem !== undefined) return { at: `.toolConfig.retrievalConfig${problem.at}`, reason: problem.reason };
      } else if (key === "includeServerSideToolInvocations") {
        if (typeof value !== "boolean") return { at: `.toolConfig.${key}`, reason: "expected a boolean" };
      } else {
        return { at: `.toolConfig.${key}`, reason: "is not a built-in tool control" };
      }
    }
  }
  return undefined;
}

function isServerToolPart(payload: string): payload is GeminiServerToolPart {
  return (GEMINI_SERVER_TOOL_PARTS as readonly string[]).includes(payload);
}

// A built-in tool's Part has no canonical form. It is kept whole, signature
// included, as an opaque item of the assistant turn it came in, which the
// public Gemini dialect returns as it came and this encoder replays.
function serverToolItem(
  part: Record<string, unknown>,
  nativeType: GeminiServerToolPart,
  assistantMessageId: string,
): OutputItem {
  return {
    type: "opaque",
    id: createCanonicalIdGenerator().next("item"),
    idSource: "router",
    dialect: "google.gemini",
    nativeType,
    data: json(part, `$.${nativeType}`) as JsonObject,
    assistantMessageId,
  };
}

function assertGeminiFunctionCall(raw: unknown, path: string): void {
  const call = object(raw, path);
  const unknown = Object.keys(call).find((key) => call[key] !== undefined && key !== "name" && key !== "args" && key !== "id");
  if (unknown !== undefined) throw new TypeError(`${path}.${unknown} is not supported`);
  if (typeof call["name"] !== "string" || call["name"] === "") throw new TypeError(`${path}.name must be a non-empty string`);
  if (call["id"] !== undefined && (typeof call["id"] !== "string" || call["id"] === "")) throw new TypeError(`${path}.id must be a non-empty string`);
  const args = call["args"];
  if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) throw new TypeError(`${path}.args must be an object`);
}

// Results answer calls by id, so one id must name one call in a turn.
function claimCallId(callIds: Set<string>, providerId: string | undefined): void {
  if (providerId === undefined) return;
  if (callIds.has(providerId)) throw new TypeError("Gemini turn repeats a function call id");
  callIds.add(providerId);
}

export interface GeminiIngressContext extends ProviderIngressContext {
  /** Translate Google Search pairs only for canonical search requests. */
  readonly translateWebSearch?: boolean;
}

function decodeCandidate(
  raw: unknown,
  rawResponse: Record<string, unknown>,
  context: GeminiIngressContext,
  responseIndex: number,
  assistantMessageId = createCanonicalIdGenerator().next("message"),
): { response: CanonicalResponse; candidateIndex: number } {
  const candidate = object(raw, `$.candidates[${responseIndex}]`);
  assertKnownCandidateFields(candidate);
  const candidateIndex = finite(candidate["index"]) ?? responseIndex;
  if (!Number.isInteger(candidateIndex) || candidateIndex < 0)
    throw new TypeError("invalid Gemini candidate index");
  const parts = candidateParts(candidate, `$.candidates[${responseIndex}]`);
  const output: OutputItem[] = [];
  const searches = context.translateWebSearch === true ? new GeminiSearchCalls() : undefined;
  const callIds = new Set<string>();
  let openText: Extract<OutputItem, { type: "message" }> | undefined;
  const closeText = (): void => {
    openText = undefined;
  };
  parts.forEach((rawPart, partIndex) => {
    const part = object(
      rawPart,
      `$.candidates[${responseIndex}].content.parts[${partIndex}]`,
    );
    const payload = classifyGeminiPart(part, `$.candidates[${responseIndex}].content.parts[${partIndex}]`);
    if (isServerToolPart(payload)) {
      closeText();
      const item = searches === undefined
        ? serverToolItem(part, payload, assistantMessageId)
        : searches.accept(part, payload, assistantMessageId, output.length);
      if (item !== undefined) output.push(item);
      return;
    }
    const state = signature(part);
    if (typeof part["text"] === "string") {
      // Gemini closes a step with a content-free text part that only carries a
      // thought signature.  Google requires that signature back on the step's
      // functionCall part, which carries its own, so the part is not content:
      // opening a canonical text part for it would publish an empty text block.
      if (part["text"] === "" && part["thought"] !== true) return;
      if (part["thought"] === true) {
        closeText();
        output.push({
          type: "reasoning",
          id: createCanonicalIdGenerator().next("reasoning"),
          idSource: "router",
          assistantMessageId,
          status: "completed",
          content: [
            {
              type: "reasoning_text",
              text: part["text"],
              ...(state !== undefined ? { providerState: state } : {}),
            },
          ],
          summary: [],
        });
      } else if (
        state === undefined &&
        openText !== undefined &&
        Array.isArray(openText.content)
      ) {
        const prior = openText.content[0];
        if (prior?.type === "output_text") {
          const updated: typeof openText = {
            ...openText,
            content: [{
              ...prior, text: prior.text + part["text"],
              annotations: [...prior.annotations, ...(searches?.annotations(
                candidate["groundingMetadata"], part["text"], partIndex, prior.text.length,
              ) ?? [])],
            }],
          };
          output[output.length - 1] = updated;
          openText = updated;
        }
      } else {
        const item: Extract<OutputItem, { type: "message" }> = {
          type: "message",
          id: createCanonicalIdGenerator().next("message"),
        idSource: "router",
          assistantMessageId,
          status: "completed",
          role: "assistant",
          content: [
            {
              type: "output_text",
              text: part["text"],
              annotations: searches?.annotations(candidate["groundingMetadata"], part["text"], partIndex) ?? [],
              ...(state !== undefined ? { providerState: state } : {}),
            },
          ],
        };
        output.push(item);
        openText = state === undefined ? item : undefined;
      }
      return;
    }
    closeText();
    if (
      typeof part["functionCall"] === "object" &&
      part["functionCall"] !== null
    ) {
      const call = part["functionCall"] as Record<string, unknown>;
      const providerId = typeof call["id"] === "string" ? call["id"] : undefined;
      claimCallId(callIds, providerId);
      const name = call["name"] as string;
      if (context.customToolNames?.has(name) === true) {
        output.push({
          type: "custom_tool_call",
          id: createCanonicalIdGenerator().next("call"),
          idSource: "router",
          assistantMessageId,
          status: "completed",
          callId: providerId ?? createCanonicalIdGenerator().next("call"),
          callIdSource: providerId !== undefined ? "provider" : "router",
          name,
          input: customToolInput(call["args"], name),
        });
        return;
      }
      output.push({
        type: "function_call",
        id: createCanonicalIdGenerator().next("call"),
        idSource: "router",
        assistantMessageId,
        status: "completed",
        callId: providerId ?? createCanonicalIdGenerator().next("call"),
        callIdSource: providerId !== undefined ? "provider" : "router",
        name,
        arguments: JSON.stringify(
          json(call["args"] ?? {}, "$.functionCall.args"),
        ),
        ...(state !== undefined ? { providerState: state } : {}),
      });
      return;
    }
    if (typeof part["inlineData"] === "object" && part["inlineData"] !== null) {
      if (state !== undefined)
        throw new TypeError("Gemini thoughtSignature cannot target inlineData");
      const data = part["inlineData"] as Record<string, unknown>;
      const mimeType =
        typeof data["mimeType"] === "string"
          ? data["mimeType"]
          : "application/octet-stream";
      output.push({
        type: "message",
        id: createCanonicalIdGenerator().next("message"),
        idSource: "router",
        assistantMessageId,
        status: "completed",
        role: "assistant",
        content: [
          {
            type: "output_media",
            modality: modality(mimeType),
            source: {
              type: "base64",
              mediaType: mimeType,
              data: typeof data["data"] === "string" ? data["data"] : "",
            },
          },
        ],
      });
      return;
    }
    if (typeof part["fileData"] === "object" && part["fileData"] !== null) {
      if (state !== undefined)
        throw new TypeError("Gemini thoughtSignature cannot target fileData");
      const data = part["fileData"] as Record<string, unknown>;
      const mimeType =
        typeof data["mimeType"] === "string"
          ? data["mimeType"]
          : "application/octet-stream";
      output.push({
        type: "message",
        id: createCanonicalIdGenerator().next("message"),
        idSource: "router",
        assistantMessageId,
        status: "completed",
        role: "assistant",
        content: [
          {
            type: "output_media",
            modality: modality(mimeType),
            source: {
              type: "url",
              url: typeof data["fileUri"] === "string" ? data["fileUri"] : "",
              mediaType: mimeType,
            },
          },
        ],
      });
      return;
    }
    throw new TypeError(
      `unsupported populated Gemini part at index ${partIndex}`,
    );
  });
  for (const { outputIndex, item } of searches?.finish(candidate["groundingMetadata"]) ?? [])
    output[outputIndex] = item;
  const nativeId =
    typeof rawResponse["responseId"] === "string"
      ? rawResponse["responseId"]
      : undefined;
  const id = context.publicResponseIdFor(
    { inputIndex: 0, candidateIndex },
    nativeId,
  );
  const decodedUsage = usage(rawResponse["usageMetadata"], context.profile);
  const term = termination(
    candidate["finishReason"],
    output.some(isToolCall),
  );
  // A candidate legitimately decodes to no output at all: a stop sequence that
  // matched the first tokens leaves `content: {}` behind, and a content-free
  // text carrier is skipped above. The streamed decoder completes the same
  // candidate as an empty turn, so neither path rejects one.
  return {
    response: {
      id,
      ...(nativeId !== undefined ? { providerResponseId: nativeId } : {}),
      object: "response",
      provider: context.profile.provider,
      model:
        typeof rawResponse["modelVersion"] === "string" && rawResponse["modelVersion"] !== ""
          ? rawResponse["modelVersion"]
          : (context.requestModel ?? ""),
      createdAt: Math.floor(Date.now() / 1000),
      completedAt: Math.floor(Date.now() / 1000),
      status: responseStatus(term),
      output,
      ...(decodedUsage?.canonical === undefined ? {} : { usage: decodedUsage.canonical }),
      termination: term,
    extensions: {
      "google.gemini": {
          ...candidateMetadata(candidate, `$.candidates[${responseIndex}]`),
          ...(decodedUsage === undefined ? {} : { usageMetadata: decodedUsage.native }),
          ...(modelStatus(rawResponse["modelStatus"], "$.modelStatus") === undefined ? {} : { modelStatus: modelStatus(rawResponse["modelStatus"], "$.modelStatus")! }),
          ...(typeof rawResponse["modelVersion"] === "string"
            ? { modelVersion: rawResponse["modelVersion"] }
            : {}),
        },
      },
    },
    candidateIndex,
  };
}

export function decodeGeminiResponse(
  raw: unknown,
  context: GeminiIngressContext,
): ModelInvocationResult {
  const value = object(raw, "$");
  const candidates = value["candidates"];
  if (candidates !== undefined && !Array.isArray(candidates)) throw new TypeError("Gemini response candidates must be an array");
  // Gemini may successfully return a prompt-level safety block with no
  // candidates. Preserve that native terminal shape at invocation level; a
  // fabricated assistant candidate would be semantically false. Empty or
  // candidate-less ordinary successes remain invalid provider responses.
  if (candidates === undefined || candidates.length === 0) {
    if (value["promptFeedback"] === undefined) throw new TypeError("Gemini response has no candidates");
    const promptFeedback = json(value["promptFeedback"], "$.promptFeedback");
    if (typeof promptFeedback !== "object" || promptFeedback === null || Array.isArray(promptFeedback)) {
      throw new TypeError("Gemini promptFeedback must be an object");
    }
    const feedback = promptFeedback as JsonObject;
    if (typeof feedback["blockReason"] !== "string" || feedback["blockReason"] === "") {
      throw new TypeError("Gemini candidate-less response requires promptFeedback.blockReason");
    }
    const aggregateUsage = usage(value["usageMetadata"], context.profile);
    const status = modelStatus(value["modelStatus"], "$.modelStatus");
    return {
      invocation: { id: context.publicResponseIdFor({ inputIndex: 0, candidateIndex: 0 }), ...(typeof value["responseId"] === "string" ? { providerInvocationId: value["responseId"] } : {}), ...(typeof value["modelVersion"] === "string" ? { model: value["modelVersion"] } : {}), ...(aggregateUsage?.canonical === undefined ? {} : { usage: aggregateUsage.canonical }) },
      responses: [], coordinates: [],
      extensions: { "google.gemini": { promptFeedback, ...(aggregateUsage === undefined ? {} : { usageMetadata: aggregateUsage.native }), ...(status === undefined ? {} : { modelStatus: status }) } },
    };
  }
  const decoded = candidates.map((candidate, index) =>
    decodeCandidate(candidate, value, context, index),
  );
  const seen = new Set<number>();
  decoded.forEach((entry) => {
    if (seen.has(entry.candidateIndex))
      throw new TypeError("duplicate Gemini candidate index");
    seen.add(entry.candidateIndex);
  });
  const responses = decoded.map((entry) => entry.response);
  const coordinates = decoded.map((entry, responseIndex) => ({
    responseIndex,
    inputIndex: 0,
    candidateIndex: entry.candidateIndex,
  }));
  if (responses.length > 1) {
    const aggregateUsage = usage(value["usageMetadata"], context.profile);
    const status = modelStatus(value["modelStatus"], "$.modelStatus");
    return {
      invocation: {
        id: responses[0]!.id,
        ...(typeof value["responseId"] === "string"
          ? { providerInvocationId: value["responseId"] }
          : {}),
        ...(typeof value["modelVersion"] === "string"
          ? { model: value["modelVersion"] }
          : {}),
        ...(aggregateUsage?.canonical === undefined ? {} : { usage: aggregateUsage.canonical }),
      },
      responses: responses.map(({ usage: _usage, ...candidate }) => candidate),
      coordinates,
      extensions: { "google.gemini": { ...(value["promptFeedback"] === undefined ? {} : { promptFeedback: json(value["promptFeedback"], "$.promptFeedback") as JsonObject }), ...(aggregateUsage === undefined ? {} : { usageMetadata: aggregateUsage.native }), ...(status === undefined ? {} : { modelStatus: status }) } },
    };
  }
  return {
    responses, coordinates,
    extensions: { "google.gemini": { ...(value["promptFeedback"] === undefined ? {} : { promptFeedback: json(value["promptFeedback"], "$.promptFeedback") as JsonObject }), ...(modelStatus(value["modelStatus"], "$.modelStatus") === undefined ? {} : { modelStatus: modelStatus(value["modelStatus"], "$.modelStatus")! }) } },
  };
}

interface CandidateState {
  readonly responseIndex: number;
  readonly candidateIndex: number;
  readonly responseId: string;
  providerResponseId?: string;
  readonly accumulator: CanonicalStreamAccumulator;
  readonly assistantMessageId: string;
  readonly callIds: Set<string>;
  readonly searches?: GeminiSearchCalls;
  sequence: number;
  nextOutputIndex: number;
  active?: { type: "text" | "reasoning"; outputIndex: number; itemId: string };
  model: string;
  termination?: Termination;
  metadata?: JsonObject;
}
export interface GeminiStreamDecoder {
  decode(raw: unknown): readonly ModelStreamEvent[];
  finish(): readonly ModelStreamEvent[];
}

export function createGeminiStreamDecoder(
  context: GeminiIngressContext,
): GeminiStreamDecoder {
  const states = new Map<number, CandidateState>();
  let latestUsage: Usage | undefined;
  let latestNativeUsage: JsonObject | undefined;
  let stableNativeId: string | undefined;
  let promptFeedback: JsonObject | undefined;
  let latestModelStatus: JsonObject | undefined;
  let invocationModel: string | undefined;
  const emit = (
    state: CandidateState,
    event: CanonicalStreamEvent,
  ): ModelStreamEvent => {
    state.accumulator.apply(event);
    return {
      responseIndex: state.responseIndex,
      inputIndex: 0,
      candidateIndex: state.candidateIndex,
      event,
    };
  };
  const common = (state: CandidateState) => ({
    sequenceNumber: state.sequence++,
    responseId: state.responseId,
  });
  // A stream that never reports modelVersion still answers for the requested
  // model, as a buffered response does; `state.model` keeps only what Gemini
  // reported, so a changed modelVersion is still caught.
  const responseModel = (state: CandidateState): string =>
    state.model !== "" ? state.model : (context.requestModel ?? "");
  const ensure = (
    candidateIndex: number,
    wire: Record<string, unknown>,
    out: ModelStreamEvent[],
  ): CandidateState => {
    const existing = states.get(candidateIndex);
    if (existing !== undefined) return existing;
    const nativeId =
      typeof wire["responseId"] === "string" ? wire["responseId"] : undefined;
    if (
      stableNativeId !== undefined &&
      nativeId !== undefined &&
      stableNativeId !== nativeId
    )
      throw new TypeError("Gemini stream responseId changed");
    stableNativeId ??= nativeId;
    const state: CandidateState = {
      responseIndex: states.size,
      candidateIndex,
      responseId: context.publicResponseIdFor(
        { inputIndex: 0, candidateIndex },
        nativeId,
      ),
      ...(nativeId !== undefined ? { providerResponseId: nativeId } : {}),
      accumulator: new CanonicalStreamAccumulator(),
      assistantMessageId: createCanonicalIdGenerator().next("message"),
      callIds: new Set(),
      ...(context.translateWebSearch === true ? { searches: new GeminiSearchCalls() } : {}),
      sequence: 0,
      nextOutputIndex: 0,
      model:
        typeof wire["modelVersion"] === "string" ? wire["modelVersion"] : "",
    };
    states.set(candidateIndex, state);
    out.push(
      emit(state, {
        type: "response.created",
        ...common(state),
        response: {
          id: state.responseId,
          ...(nativeId !== undefined ? { providerResponseId: nativeId } : {}),
          object: "response",
          provider: context.profile.provider,
          model: responseModel(state),
          createdAt: Math.floor(Date.now() / 1000),
          status: "in_progress",
          output: [],
        },
      }),
    );
    return state;
  };
  const completePart = (state: CandidateState, outputIndex: number, out: ModelStreamEvent[]): void => {
    let item = state.accumulator.current()?.output[outputIndex];
    if (item === undefined)
      throw new TypeError("Gemini accumulator lost active part");
    if (state.searches && item.type === "message" && item.role === "assistant" && typeof item.content !== "string") {
      const current = item.content[0];
      if (current?.type === "output_text") {
        const annotations = state.searches.closeText(outputIndex, state.metadata?.["groundingMetadata"], current.text);
        for (const [annotationIndex, annotation] of annotations.entries()) {
          out.push(emit(state, {
            type: "response.output_text.annotation.added", ...common(state),
            itemId: item.id, outputIndex, contentIndex: 0, annotationIndex, annotation,
          }));
        }
        if (annotations.length) item = { ...item, content: [{ ...current, annotations }] };
      }
    }
    const part =
      item.type === "reasoning"
        ? item.content[0]
        : item.type === "message" &&
            item.role === "assistant" &&
            Array.isArray(item.content)
          ? item.content[0]
          : undefined;
    if (part !== undefined) {
      if (part.type === "output_text")
        out.push(
          emit(state, {
            type: "response.output_text.done",
            ...common(state),
            itemId: item.id,
            outputIndex,
            contentIndex: 0,
            text: part.text,
          }),
        );
      else if (part.type === "reasoning_text")
        out.push(
          emit(state, {
            type: "response.reasoning_text.done",
            ...common(state),
            itemId: item.id,
            outputIndex,
            contentIndex: 0,
            text: part.text,
          }),
        );
      out.push(
        emit(state, {
          type: "response.content_part.done",
          ...common(state),
          itemId: item.id,
          outputIndex,
          contentIndex: 0,
          part,
        }),
      );
    }
    out.push(
      emit(state, {
        type: "response.output_item.done",
        ...common(state),
        outputIndex,
        item: { ...item, status: "completed" } as OutputItem,
      }),
    );
  };
  const close = (state: CandidateState, out: ModelStreamEvent[]): void => {
    if (state.active === undefined) return;
    const { type, outputIndex } = state.active;
    delete state.active;
    if (type === "text" && state.searches?.deferText(outputIndex)) return;
    completePart(state, outputIndex, out);
  };
  const text = (
    state: CandidateState,
    kind: "text" | "reasoning",
    delta: string,
    signed: string | undefined,
    firstInFrame: boolean,
    out: ModelStreamEvent[],
  ): void => {
    const continues = signed === undefined && state.active?.type === kind;
    if (!continues) {
      close(state, out);
      const outputIndex = state.nextOutputIndex++;
      const itemId = createCanonicalIdGenerator().next(
        kind === "reasoning" ? "reasoning" : "message",
      );
      const part: OutputContentPart =
        kind === "reasoning"
          ? { type: "reasoning_text", text: "" }
          : { type: "output_text", text: "", annotations: [] };
      const item: OutputItem =
        kind === "reasoning"
          ? {
              type: "reasoning",
              id: itemId,
              idSource: "router",
              assistantMessageId: state.assistantMessageId,
              status: "in_progress",
              content: [
                part as Extract<OutputContentPart, { type: "reasoning_text" }>,
              ],
              summary: [],
            }
          : {
              type: "message",
              id: itemId,
              idSource: "router",
              assistantMessageId: state.assistantMessageId,
              status: "in_progress",
              role: "assistant",
              content: [part],
            };
      state.active = { type: kind, outputIndex, itemId };
      out.push(
        emit(state, {
          type: "response.output_item.added",
          ...common(state),
          outputIndex,
          item,
        }),
      );
      out.push(
        emit(state, {
          type: "response.content_part.added",
          ...common(state),
          itemId,
          outputIndex,
          contentIndex: 0,
          part,
        }),
      );
    }
    state.searches?.streamPart(continues && firstInFrame, kind === "text" ? delta : undefined);
    const active = state.active;
    if (active === undefined) return;
    if (signed !== undefined)
      out.push(
        emit(state, {
          type: "response.provider_replay_state.added",
          ...common(state),
          itemId: active.itemId,
          outputIndex: active.outputIndex,
          contentIndex: 0,
          state: {
            type: "google.thought_signature",
            signature: signed,
            encoding: "base64",
          },
        }),
      );
    out.push(
      emit(state, {
        type:
          kind === "reasoning"
            ? "response.reasoning_text.delta"
            : "response.output_text.delta",
        ...common(state),
        itemId: active.itemId,
        outputIndex: active.outputIndex,
        contentIndex: 0,
        delta,
      }),
    );
  };
  return {
    decode(raw) {
      const wire = object(raw, "$");
      const out: ModelStreamEvent[] = [];
      const frameNativeId = typeof wire["responseId"] === "string" ? wire["responseId"] : undefined;
      if (stableNativeId !== undefined && frameNativeId !== undefined && stableNativeId !== frameNativeId) {
        throw new TypeError("Gemini stream responseId changed");
      }
      stableNativeId ??= frameNativeId;
      if (frameNativeId !== undefined) for (const state of states.values()) state.providerResponseId ??= frameNativeId;
      if (typeof wire["modelVersion"] === "string") {
        if (invocationModel !== undefined && invocationModel !== wire["modelVersion"]) throw new TypeError("Gemini stream modelVersion changed");
        invocationModel = wire["modelVersion"];
        for (const state of states.values()) {
          if (state.model !== "" && state.model !== invocationModel) throw new TypeError("Gemini stream modelVersion changed");
          state.model = invocationModel;
        }
      }
      if (wire["promptFeedback"] !== undefined) {
        const feedback = json(wire["promptFeedback"], "$.promptFeedback");
        if (typeof feedback !== "object" || feedback === null || Array.isArray(feedback)) throw new TypeError("Gemini stream promptFeedback must be an object");
        if (promptFeedback !== undefined) throw new TypeError("Gemini stream repeated promptFeedback");
        promptFeedback = feedback as JsonObject;
      }
      if (wire["modelStatus"] !== undefined) {
        const status = modelStatus(wire["modelStatus"], "$.modelStatus");
        if (latestModelStatus !== undefined && JSON.stringify(latestModelStatus) !== JSON.stringify(status)) throw new TypeError("Gemini stream modelStatus changed");
        latestModelStatus = status;
      }
      if (wire["usageMetadata"] !== undefined) {
        const decodedUsage = usage(wire["usageMetadata"], context.profile);
        if (decodedUsage === undefined) throw new TypeError("Gemini stream usageMetadata must be an object");
        const merged = { ...(latestNativeUsage ?? {}), ...decodedUsage.native } as JsonObject;
        const contributors = ["promptTokenCount", "toolUsePromptTokenCount", "candidatesTokenCount", "thoughtsTokenCount"];
        const changedContributor = contributors.some((key) => {
          const next = decodedUsage.native[key];
          return next !== undefined && (latestNativeUsage?.[key] ?? 0) !== next;
        });
        // A frame's total covers only the counts it reports: the frame that
        // carries a code execution result reports the prompt alone, so its
        // total cannot stand beside the output counts an earlier frame gave.
        const omittedContributor = contributors.some((key) => decodedUsage.native[key] === undefined && latestNativeUsage?.[key] !== undefined);
        if ((decodedUsage.native["totalTokenCount"] === undefined && changedContributor)
          || (decodedUsage.native["totalTokenCount"] !== undefined && omittedContributor))
          delete (merged as Record<string, JsonValue>)["totalTokenCount"];
        const effectiveUsage = usage(merged, context.profile);
        if (effectiveUsage === undefined) throw new TypeError("Gemini stream usageMetadata must be an object");
        latestNativeUsage = effectiveUsage.native;
        latestUsage = effectiveUsage.canonical;
      }
      const candidates = wire["candidates"];
      if (candidates === undefined) return out;
      if (!Array.isArray(candidates)) throw new TypeError("Gemini stream candidates must be an array when present");
      for (const [fallbackIndex, rawCandidate] of candidates.entries()) {
        const candidate = object(rawCandidate, "$.candidates[]");
        assertKnownCandidateFields(candidate);
        const candidateIndex = finite(candidate["index"]) ?? fallbackIndex;
        const state = ensure(candidateIndex, wire, out);
        if (
          typeof wire["modelVersion"] === "string" &&
          state.model !== "" &&
          wire["modelVersion"] !== state.model
        )
          throw new TypeError("Gemini stream modelVersion changed");
        if (typeof wire["modelVersion"] === "string")
          state.model = wire["modelVersion"];
        state.metadata = {
          ...state.metadata,
          ...candidateMetadata(candidate, "$.candidates[]"),
        };
        const parts = candidateParts(candidate, "$.candidates[]");
        for (const [frameIndex, rawPart] of parts.entries()) {
          const part = object(rawPart, "$.parts[]");
          const payload = classifyGeminiPart(part, "$.parts[]");
          const carrier = part["text"] === "" && part["thought"] !== true;
          if (!carrier && state.termination !== undefined)
            throw new TypeError("Gemini stream candidate continued after its finish reason");
          const signed =
            typeof part["thoughtSignature"] === "string"
              ? part["thoughtSignature"]
              : undefined;
          if (typeof part["text"] === "string" && !carrier) {
            text(
              state,
              part["thought"] === true ? "reasoning" : "text",
              part["text"],
              signed,
              frameIndex === 0,
              out,
            );
            continue;
          }
          state.searches?.streamPart();
          if (carrier) continue;
          close(state, out);
          if (isServerToolPart(payload)) {
            // Gemini sends each server-side tool Part whole, in one frame.
            const item = state.searches === undefined
              ? serverToolItem(part, payload, state.assistantMessageId)
              : state.searches.accept(part, payload, state.assistantMessageId, state.nextOutputIndex);
            if (item === undefined) continue;
            const outputIndex = state.nextOutputIndex++;
            out.push(emit(state, { type: "response.output_item.added", ...common(state), outputIndex, item }));
            if (state.searches === undefined)
              out.push(emit(state, { type: "response.output_item.done", ...common(state), outputIndex, item }));
            continue;
          }
          if (
            typeof part["functionCall"] === "object" &&
            part["functionCall"] !== null
          ) {
            const call = part["functionCall"] as Record<string, unknown>;
            const outputIndex = state.nextOutputIndex++;
            const providerId =
              typeof call["id"] === "string" ? call["id"] : undefined;
            claimCallId(state.callIds, providerId);
            const callName = call["name"] as string;
            if (context.customToolNames?.has(callName) === true) {
              const custom: Extract<OutputItem, { type: "custom_tool_call" }> =
                {
                  type: "custom_tool_call",
                  id: createCanonicalIdGenerator().next("call"),
                  idSource: "router",
                  assistantMessageId: state.assistantMessageId,
                  status: "in_progress",
                  callId:
                    providerId ?? createCanonicalIdGenerator().next("call"),
                  callIdSource:
                    providerId !== undefined ? "provider" : "router",
                  name: callName,
                  input: customToolInput(call["args"], callName),
                };
              out.push(
                emit(state, {
                  type: "response.output_item.added",
                  ...common(state),
                  outputIndex,
                  // The following delta owns the input bytes exactly once.
                  item: { ...custom, input: "" },
                }),
              );
              if (custom.input !== "")
                out.push(
                  emit(state, {
                    type: "response.custom_tool_call_input.delta",
                    ...common(state),
                    itemId: custom.id,
                    outputIndex,
                    delta: custom.input,
                  }),
                );
              out.push(
                emit(state, {
                  type: "response.custom_tool_call_input.done",
                  ...common(state),
                  itemId: custom.id,
                  outputIndex,
                  value: custom.input,
                }),
              );
              out.push(
                emit(state, {
                  type: "response.output_item.done",
                  ...common(state),
                  outputIndex,
                  item: { ...custom, status: "completed" },
                }),
              );
              continue;
            }
            const item: Extract<OutputItem, { type: "function_call" }> = {
              type: "function_call",
              id: createCanonicalIdGenerator().next("call"),
              idSource: "router",
              assistantMessageId: state.assistantMessageId,
              status: "in_progress",
              callId: providerId ?? createCanonicalIdGenerator().next("call"),
              callIdSource: providerId !== undefined ? "provider" : "router",
              name: callName,
              arguments: JSON.stringify(json(call["args"] ?? {}, "$.args")),
              ...(signed !== undefined
                ? {
                    providerState: [
                      {
                        type: "google.thought_signature",
                        signature: signed,
                        encoding: "base64",
                      },
                    ],
                  }
                : {}),
            };
            out.push(
              emit(state, {
                type: "response.output_item.added",
                ...common(state),
                outputIndex,
                // The following delta owns the argument bytes exactly once.
                item: { ...item, arguments: "" },
              }),
            );
            out.push(
              emit(state, {
                type: "response.function_call_arguments.delta",
                ...common(state),
                itemId: item.id,
                outputIndex,
                delta: item.arguments,
              }),
            );
            out.push(
              emit(state, {
                type: "response.function_call_arguments.done",
                ...common(state),
                itemId: item.id,
                outputIndex,
                name: item.name,
                value: item.arguments,
              }),
            );
            out.push(
              emit(state, {
                type: "response.output_item.done",
                ...common(state),
                outputIndex,
                item: { ...item, status: "completed" },
              }),
            );
            continue;
          }
          const decoded = decodeCandidate(
            { index: candidateIndex, content: { parts: [part] } },
            wire,
            context,
            0,
            state.assistantMessageId,
          ).response.output[0];
          if (decoded === undefined)
            throw new TypeError("Gemini media part did not decode");
          const outputIndex = state.nextOutputIndex++;
          out.push(
            emit(state, {
              type: "response.output_item.added",
              ...common(state),
              outputIndex,
              item: { ...decoded, status: "in_progress" } as OutputItem,
            }),
          );
          const media =
            decoded.type === "message" &&
            decoded.role === "assistant" &&
            Array.isArray(decoded.content)
              ? decoded.content[0]
              : undefined;
          if (media !== undefined) {
            out.push(
              emit(state, {
                type: "response.content_part.added",
                ...common(state),
                itemId: decoded.id,
                outputIndex,
                contentIndex: 0,
                part: media,
              }),
            );
            out.push(
              emit(state, {
                type: "response.content_part.done",
                ...common(state),
                itemId: decoded.id,
                outputIndex,
                contentIndex: 0,
                part: media,
              }),
            );
          }
          out.push(
            emit(state, {
              type: "response.output_item.done",
              ...common(state),
              outputIndex,
              item: decoded,
            }),
          );
        }
        if (candidate["finishReason"] !== undefined)
          state.termination = termination(
            candidate["finishReason"],
            state.accumulator
              .current()
              ?.output.some(isToolCall) ?? false,
          );
      }
      return out;
    },
    finish() {
      const out: ModelStreamEvent[] = [];
      const orderedStates = [...states.values()].sort(
        (a, b) => a.responseIndex - b.responseIndex,
      );
      if (orderedStates.length === 0) {
        if (promptFeedback === undefined) throw new TypeError("Gemini stream ended without any candidates");
        if (typeof promptFeedback.blockReason !== 'string' || promptFeedback.blockReason === '') throw new TypeError("Gemini stream promptFeedback requires blockReason without candidates");
        return [{
          event: {
            type: "invocation.completed", sequenceNumber: 0,
            result: {
              invocation: {
                id: context.publicResponseIdFor({ inputIndex: 0, candidateIndex: 0 }),
                ...(stableNativeId === undefined ? {} : { providerInvocationId: stableNativeId }),
                ...(invocationModel === undefined ? {} : { model: invocationModel }),
                ...(latestUsage === undefined ? {} : { usage: latestUsage }),
              },
              responses: [], coordinates: [], extensions: { "google.gemini": { promptFeedback, ...(latestNativeUsage === undefined ? {} : { usageMetadata: latestNativeUsage }), ...(latestModelStatus === undefined ? {} : { modelStatus: latestModelStatus }) } },
            },
          },
        }];
      }
      if (orderedStates.some((state) => state.termination === undefined))
        throw new TypeError(
          "Gemini stream ended before every candidate had a finish reason",
        );
      for (const state of orderedStates) {
        close(state, out);
        for (const outputIndex of state.searches?.pendingText ?? [])
          completePart(state, outputIndex, out);
        for (const { outputIndex, item } of state.searches?.finish(state.metadata?.["groundingMetadata"]) ?? [])
          out.push(emit(state, { type: "response.output_item.done", ...common(state), outputIndex, item }));
        const output = state.accumulator.current()?.output ?? [];
        const term =
          state.termination ??
          termination(
            undefined,
            output.some(isToolCall),
          );
        const response: CanonicalResponse = {
          id: state.responseId,
          ...(state.providerResponseId !== undefined || stableNativeId !== undefined
            ? { providerResponseId: state.providerResponseId ?? stableNativeId! }
            : {}),
          object: "response",
          provider: context.profile.provider,
          model: responseModel(state),
          createdAt:
            state.accumulator.current()?.createdAt ??
            Math.floor(Date.now() / 1000),
          completedAt: Math.floor(Date.now() / 1000),
          status: responseStatus(term),
          output,
          ...(latestUsage !== undefined && orderedStates.length === 1
            ? { usage: latestUsage }
            : {}),
          termination: term,
          extensions: {
            "google.gemini": {
              ...(state.model !== "" ? { modelVersion: state.model } : {}),
              ...(latestNativeUsage === undefined ? {} : { usageMetadata: latestNativeUsage }),
              ...(latestModelStatus === undefined ? {} : { modelStatus: latestModelStatus }),
              ...state.metadata,
              ...(promptFeedback === undefined || state !== orderedStates[0] ? {} : { promptFeedback }),
            },
          },
        };
        const wrapped = emit(state, {
          type:
            response.status === "completed"
              ? "response.completed"
              : response.status === "failed"
                ? "response.failed"
                : "response.incomplete",
          ...common(state),
          response,
        });
        out.push(
          state.responseIndex === 0 && orderedStates.length > 1
            ? {
                ...wrapped,
                invocation: {
                  id: orderedStates[0]!.responseId,
                  ...(stableNativeId !== undefined
                    ? { providerInvocationId: stableNativeId }
                    : {}),
                  ...(state.model !== "" ? { model: state.model } : {}),
                  ...(latestUsage !== undefined ? { usage: latestUsage } : {}),
                },
              }
            : wrapped,
        );
      }
      return out;
    },
  };
}

export const GEMINI_PROFILE: ProviderProfile = {
  id: "google:ai-studio:gemini",
  provider: "google",
  dialect: "google.gemini",
  capabilities: {
    ordered_parts: "native",
    multimodal: "native",
    reasoning: "native",
    reasoning_effort: "native",
    function_tools: "native",
    structured_output: "native",
    candidate_coordinates: "native",
    streaming: "native",
  },
  usage: {
    inputTokens: "cache_inclusive",
    outputTokens: "reasoning_exclusive",
    streaming: "cumulative",
  },
  reasoningEffort: { named: ["none", "minimal", "low", "medium", "high", "xhigh"] },
  functionInputSchema: {
    presence: "optional",
    nullability: "non_null",
    topLevel: "general_json_schema",
  },
  degradations: [
    foreignAnthropicBetaDegradation(
      "provider.degradation.google.public_beta_omitted",
      "Gemini GenerateContent",
    ),
    foreignCacheBreakpointDegradation(
      "provider.degradation.google.cache_control_omitted",
      "Gemini GenerateContent",
    ),
    {
      code: "provider.degradation.google.prompt_cache_hint_omitted",
      when: { all: ["prompt_cache.transport_hint"] },
      path: "$.promptCache",
      feature: "prompt cache transport hint",
      action: "omit",
      semantic: "advisory",
      source: "prompt_cache.transport_hint",
      target: "provider_default",
      reason:
        "Gemini has no exact carrier for the portable prompt-cache transport hint.",
    },
    {
      code: "provider.degradation.google.reasoning_encrypted_content_omitted",
      when: { all: ["responses.reasoning_encrypted_content"] },
      path: "$.include",
      feature: "encrypted reasoning output request",
      action: "omit",
      semantic: "operational",
      source: "responses.reasoning_encrypted_content",
      target: "router_continuation_store",
      reason:
        "Gemini replay state is retained by the router instead of exposed as OpenAI encrypted reasoning.",
    },
    {
      code: "provider.degradation.google.reasoning_summary_omitted",
      when: { all: ["reasoning.summary.auto"] },
      path: "$.reasoning.summary",
      feature: "automatic reasoning summary",
      action: "omit",
      semantic: "advisory",
      source: "reasoning.summary.auto",
      target: "provider_default",
      reason:
        "Gemini cannot produce the OpenAI Responses automatic summary contract for this portable request.",
    },
    {
      code: "provider.degradation.google.parallel_tool_calls_serialized",
      when: { all: ["tool_calls.parallel_disabled"] },
      path: "$.parallelToolCalls",
      feature: "parallel tool control",
      action: "serialize",
      semantic: "operational",
      source: "tool_calls.parallel_disabled",
      target: "single_function_instruction",
      reason:
        "Gemini has no native parallel-tool switch, so the request is constrained to one function per turn.",
    },
    {
      code: "provider.degradation.google.context_compaction_marker_omitted",
      when: { all: ["responses.context_compaction_marker"] },
      path: "$.input",
      feature: "Codex context-compaction marker without encrypted state",
      action: "omit",
      semantic: "operational",
      source: "responses.context_compaction_marker",
      target: "provider_history_without_marker",
      reason:
        "The marker has no provider state or model-visible content, so best-effort routing omits it.",
    },
    {
      code: "provider.degradation.google.request_metadata_omitted",
      when: { all: ["request.metadata"] },
      path: "$.metadata",
      feature: "request metadata",
      action: "omit",
      semantic: "advisory",
      source: "request.metadata",
      target: "provider_default",
      reason:
        "Gemini GenerateContent has no request-metadata carrier, so the label is dropped rather than forwarded.",
    },
    {
      code: "provider.degradation.google.context_management_noop",
      when: { all: ["request.context_management"] },
      path: "$.contextManagement",
      feature: "context management edits",
      action: "omit",
      semantic: "operational",
      source: "request.context_management",
      target: "provider_default",
      reason:
        "Cross-dialect history carries no Anthropic thinking blocks, so a clear-thinking edit has nothing to clear.",
    },
    {
      code: "provider.degradation.google.reasoning_control_omitted",
      when: { all: ["reasoning.cross_dialect_adaptive"] },
      path: "$.reasoning.mode",
      feature: "adaptive reasoning mode",
      action: "provider_default",
      semantic: "advisory",
      source: "reasoning.cross_dialect_adaptive",
      target: "provider_default",
      reason:
        "Gemini has no carrier for an Anthropic reasoning mode, so the request buys the endpoint default.",
    },
    {
      code: "provider.degradation.google.foreign_reasoning_state_dropped",
      when: { all: ["responses.foreign_reasoning_replay"] },
      path: "$.input",
      feature: "echoed Anthropic signed reasoning item",
      action: "omit",
      semantic: "operational",
      source: "responses.foreign_reasoning_replay",
      target: "provider_history_without_reasoning",
      reason:
        "The block carries another provider's signature and no Gemini-readable state, so best-effort routing omits it.",
    },
    {
      code: "provider.degradation.google.thought_signature_substituted",
      when: { all: ["responses.unsigned_replayed_call"] },
      path: "$.input",
      feature: "replayed function call without its thought signature",
      action: "approximate",
      semantic: "operational",
      source: "responses.unsigned_replayed_call",
      target: "google.skip_thought_signature_validator",
      reason:
        "Gemini admits a replayed call without its thought signature only behind its documented validator placeholder. The router has none to send: a custom tool call's signature is dropped when the call is decoded, and a function call's is no longer held once the conversation before it changed.",
    },
    {
      code: "provider.degradation.google.reasoning_display_noop",
      when: { all: ["reasoning.display_omitted"] },
      path: "$.reasoning.display",
      feature: "omitted reasoning display policy",
      action: "approximate",
      semantic: "advisory",
      source: "reasoning.display_omitted",
      target: "google.thoughts_excluded",
      reason:
        "A cross-dialect projection has no carrier for a Gemini thought part, so withholding thinking content is already what the caller asked for.",
    },
    {
      code: "provider.degradation.google.reasoning_display_omitted",
      when: { all: ["reasoning.display"] },
      path: "$.reasoning.display",
      feature: "reasoning display policy",
      action: "omit",
      semantic: "advisory",
      source: "reasoning.display",
      target: "provider_default",
      reason:
        "Gemini has no reasoning display carrier, so a presentation policy it cannot already satisfy is dropped rather than forwarded.",
    },
    {
      code: "provider.degradation.google.non_leading_instruction_hoisted",
      when: { all: ["responses.non_leading_instruction"] },
      path: "$.input",
      feature: "non-leading system or developer instruction",
      action: "approximate",
      semantic: "operational",
      source: "responses.non_leading_instruction",
      target: "google.systemInstruction",
      reason:
        "Gemini requires all system and developer instructions to be hoisted ahead of conversation history.",
    },
    documentCitationsDegradation(
      "provider.degradation.google.document_citations_omitted",
      "Gemini",
    ),
  ],
};
