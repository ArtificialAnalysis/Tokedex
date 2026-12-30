import { type CanonicalResponseRequest, type ProviderEgressContext, FidelityError } from '@tokedex/core/ir';
import {
  type GeminiRequestOptions,
  type GeminiGenerateContentBody,
  requestContractOf,
  geminiThinkingLevels,
  GEMINI_GENERATION_CONFIG_EXTENSION,
} from './request-options.js';
import { analyzeGeminiRequest } from './analyze-request.js';
import { withGeminiSearch } from '../translated-search.js';
import { encodeContents, geminiPlaces } from './request-contents.js';
import { carriedConversation } from '../../shared/conversation-details.js';
import { GOOGLE_SERIAL_TOOL_INSTRUCTION, encodeTools, customToolsCarried, geminiAllowedFunctionNames, builtInBagProblem } from './tools.js';
import { geminiPassthroughBags } from '../../shared/passthrough.js';
import { GEMINI_BUILT_IN_TOOLS_EXTENSION } from '../built-in-tools.js';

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
  const requestContract = requestContractOf(options);
  const request = withGeminiSearch(carriedConversation(original, profile, context.fidelity.policy, geminiPlaces(requestContract)), context.fidelity.policy, requestContract);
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
          ? disabledThinking
            ? {}
            : { includeThoughts: request.reasoning?.includeThoughts ?? true }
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
    ...(request.frequencyPenalty
      ? { frequencyPenalty: request.frequencyPenalty }
      : {}),
    ...(request.presencePenalty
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
  // lane of the host, then the `google.gemini` extension, each
  // shallow-merged onto the wire body. Only the Chat lane lets one replace a
  // field written before it; everywhere else that collision is refused.
  for (const { location, namespace, values } of geminiPassthroughBags(request, context.profile.provider)) {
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
