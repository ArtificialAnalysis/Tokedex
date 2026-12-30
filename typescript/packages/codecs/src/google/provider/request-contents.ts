import {
  type InputItem,
  type CanonicalResponseRequest,
  type FidelityIssue,
  type InputContentPart,
  FidelityError,
  type JsonObject,
  type OutputContentPart,
  type FidelityPolicy,
  type JsonValue,
} from '@tokedex/core/ir';
import { wholeToolResultPaths, textFollowsAttachment } from '../../shared/tool-result-order.js';
import { videoMetadataProblem } from '../video-metadata.js';
import { audioFormatMediaType } from '../../shared/audio-format.js';
import { withDocumentContext, isAnthropicCitation } from '../../shared/anthropic-document.js';
import { googleState, signedAssistantTurns, assistantReplayItems, GOOGLE_SKIP_THOUGHT_SIGNATURE, googleReplayIssue } from './thought-signatures.js';
import type { GeminiRequestContract } from './request-options.js';
import { geminiSystemItem } from '../../shared/passthrough.js';
import { holdsOnlyAName } from '../../shared/message-name.js';
import { namesCaller } from '../../shared/tool-caller.js';
import { json } from './json-value.js';
import { customToolsCarried, CUSTOM_TOOL_INPUT } from './tools.js';
import { isGeminiServerToolItem } from '../built-in-tools.js';
import type { ConversationPlaces } from '../../shared/conversation-details.js';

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
export function wholeToolResultIssues(request: CanonicalResponseRequest): FidelityIssue[] {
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

/** What Gemini has a place for in a conversation. */
export function geminiPlaces(requestContract: GeminiRequestContract): ConversationPlaces {
  return { dialect: "google.gemini", reasoningText: true, textState: true, customToolCalls: customToolsCarried(requestContract), citations: isAnthropicCitation };
}

export function encodeContents(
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
      systemParts.push(...inputParts(item.content, `${path}.content`));
      return;
    }
    if (item.type === "message" && item.role === "user") {
      append("user", inputParts(item.content, `${path}.content`));
      return;
    }
    if (holdsOnlyAName(item)) return;
    if (item.type === "message" && item.role === "assistant") {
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
      if (item.namespace !== undefined || namesCaller(item))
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
      if (item.namespace !== undefined || namesCaller(item))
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
      const name = callNames.get(item.callId) ?? item.name;
      if (name === undefined)
        throw new FidelityError([
          {
            path,
            feature: "unresolved custom tool result name",
            fidelity: "unsupported",
          },
        ]);
      if (namesCaller(item))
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
      const name = callNames.get(item.callId) ?? item.name;
      if (name === undefined)
        throw new FidelityError([
          {
            path,
            feature: "unresolved function result name",
            fidelity: "unsupported",
          },
        ]);
      if (item.namespace !== undefined || namesCaller(item))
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

function summaryRepeatsReasoning(item: {
  readonly summary: readonly { readonly text: string }[];
  readonly content: readonly { readonly text: string }[];
}): boolean {
  return (
    item.summary.map((part) => part.text).join("") ===
    item.content.map((part) => part.text).join("")
  );
}
