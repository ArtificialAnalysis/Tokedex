import { omittedItemStatusIssues } from "../../shared/item-status.js";
import { unknownFieldIssues, unreadExtensionIssues } from "../../shared/unknown-fields.js";
import {
  type CanonicalResponseRequest,
  type ProviderProfile,
  type FidelityPolicy,
  type ProviderRequestAnalysis,
  type FidelityIssue,
  FidelityError,
  type ProviderRequestFeature,
  mergeFidelityReports,
  fidelityReport,
  analyzeFunctionInputSchemas,
  analyzeReasoningEffort,
  evaluateProviderConstraints,
  applyProviderDegradations,
} from '@tokedex/core/ir';
import { GEMINI_PROFILE, IMAGE_DETAIL_OMITTED, MESSAGE_NAME_OMITTED, STRICT_TOOLS_OMITTED } from './profile.js';
import {
  type GeminiRequestOptions,
  requestContractOf,
  geminiThinkingLevels,
  refusedControlIssues,
  canonicalGenerationConfigKeys,
  GEMINI_GENERATION_CONFIG_EXTENSION,
} from './request-options.js';
import { withGeminiSearch } from '../translated-search.js';
import { customToolsCarried, encodeTools, geminiAllowedFunctionNames, geminiCustomToolNames, builtInBagProblem } from './tools.js';
import { assistantReplayItems, signedAssistantTurns } from './thought-signatures.js';
import {
  hasOtherAnthropicOptions,
  hasForeignAnthropicBetas,
  foreignAnthropicBetaIssue,
  foreignAnthropicBetaFeature,
} from '../../shared/foreign-anthropic-beta.js';
import { hasForeignCacheBreakpoints, foreignCacheBreakpointIssue, foreignCacheBreakpointFeature } from '../../shared/foreign-cache-breakpoint.js';
import { encodeContents, wholeToolResultIssues } from './request-contents.js';
import { geminiSystemItem } from '../../shared/passthrough.js';
import { documentCitationFeatures, documentContextIssues, documentCitationIssues, replayedCitationIssues } from '../../shared/anthropic-document.js';
import { imageDetailFeatures, originalImageDetailIssues, imageDetailIssues } from '../../shared/image-detail.js';
import { hasNonLeadingInstruction } from '../../shared/instruction-order.js';
import { omittedMessageNames } from '../../shared/message-name.js';
import { impliedStrictJsonIssues, omittedStrictTools } from '../../shared/strict-schema.js';
import { foreignFileReferenceIssues } from '../../shared/file-reference.js';
import { unsupportedPdfDetailIssues } from '../../shared/file-detail.js';
import { omittedFileNameIssues } from '../../shared/file-name.js';
import { duplicateToolNames } from '../../shared/tool-names.js';
import { GEMINI_BUILT_IN_TOOLS_EXTENSION, geminiBuiltInToolEntries } from '../built-in-tools.js';
import { unsentFieldIssues } from '../../shared/request-fields.js';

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

/** The Gemini body fields the encoder writes for this request. */
function claimedBodyFields(request: CanonicalResponseRequest, hasFunctionTools: boolean): Set<string> {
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
  return claimedFields;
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
  const nonLeadingInstruction = hasNonLeadingInstruction(request);
  const customTools = customToolsCarried(requestContract);
  const hasFunctionTools =
    request.tools?.some(
      (tool) => tool.type === "function" || (customTools && tool.type === "custom"),
    ) === true;
  const replayedItems = assistantReplayItems(request);
  const signedTurns = signedAssistantTurns(replayedItems, request.model);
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
      !(key === "truncation" && request.truncation === "disabled") &&
      !(key === "serviceTier" && request.serviceTier === "auto")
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
  if (nonLeadingInstruction)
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
  issues.push(...unsentFieldIssues(request, "google.generate-content", [...UNSUPPORTED, "frequencyPenalty", "presencePenalty", "seed", "topK"], issues));
  // Gemini accepts two functions with one name; only a custom tool's calls are
  // told from a function's by name.
  if (customTools)
    issues.push(...duplicateToolNames(request.tools, geminiCustomToolNames(request)));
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
  // Its NONE is about functions, and Google's own tools would still run.
  if (!hasFunctionTools && request.toolChoice === "none" && geminiBuiltInToolEntries(request).length > 0)
    issues.push({
      path: "$.toolChoice",
      feature: "tool choice \"none\" beside a Google tool",
      fidelity: "unsupported",
      reason: "Gemini takes a function calling mode only beside function declarations, so its own tools would still run.",
    });
  const claimedFields = claimedBodyFields(request, hasFunctionTools);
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
  if (nonLeadingInstruction)
    features.add("responses.non_leading_instruction");
  if (unsignedReplayedCall) features.add("responses.unsigned_replayed_call");
  if (foreignReasoningReplay) features.add("responses.foreign_reasoning_replay");
  for (const feature of documentCitationFeatures(request)) features.add(feature);
  for (const feature of imageDetailFeatures(request)) features.add(feature);
  for (const omitted of [omittedMessageNames(request, ...MESSAGE_NAME_OMITTED, { namesUncalledResults: true }), omittedStrictTools(request, ...STRICT_TOOLS_OMITTED)]) {
    issues.push(...omitted.issues);
    for (const feature of omitted.features) features.add(feature);
  }
  issues.push(...impliedStrictJsonIssues(request, "provider.google.json_schema_strict_implied", "Gemini"));
  issues.push(...refusedControlIssues(request, profile, options));
  issues.push(
    ...originalImageDetailIssues(request, "Gemini"),
    ...imageDetailIssues(request, ...IMAGE_DETAIL_OMITTED),
  );
  // Gemini reads no provider's file IDs, and a provider file URL is not a
  // Gemini file URI.
  issues.push(...foreignFileReferenceIssues(request, profile.provider, "Gemini"));
  const unknown = unknownFieldIssues(request, profile, "google.generate-content", "Gemini");
  for (const feature of unknown.features) features.add(feature);
  issues.push(...unreadExtensionIssues(request, ["providerOptions", "providerOptions.google"]));
  issues.push(...unknown.issues, ...omittedItemStatusIssues(request, "provider.google.item_status_omitted", "Gemini"));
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
