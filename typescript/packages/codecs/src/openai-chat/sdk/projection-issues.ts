import { type ProviderReplayState, type FidelityIssue, unsupported, type OutputContentPart, type OutputItem, type CanonicalResponse } from '@tokedex/core/ir';
import { chatLogprobs, chatLogprobsFromTokens } from './logprobs.js';
import { namesCaller } from '../../shared/tool-caller.js';

export function hasExtensions(value: {
  readonly extensions?: Readonly<Record<string, unknown>>;
}): boolean {
  return (
    value.extensions !== undefined && Object.keys(value.extensions).length > 0
  );
}

// Extensions other than this dialect's own namespace have no Chat carrier.
function hasForeignExtensions(value: {
  readonly extensions?: Readonly<Record<string, unknown>>;
}): boolean {
  return Object.keys(value.extensions ?? {}).some((key) => key !== "openai.chat");
}

function stateIssue(
  states: readonly ProviderReplayState[] | undefined,
  path: string,
  feature: string,
  allowed: readonly ProviderReplayState["type"][],
): FidelityIssue[] {
  if (states === undefined) return [];
  if (states.length !== 1)
    return [
      unsupported(
        path,
        feature,
        "Chat has one carrier slot and cannot retain multiple or ambiguous replay states",
      ),
    ];
  const state = states[0];
  if (state === undefined || !allowed.includes(state.type)) {
    return [
      unsupported(
        path,
        feature,
        "Chat has no lossless carrier for this provider replay state",
      ),
    ];
  }
  return [];
}

export function contentPartProjectionIssues(
  part: OutputContentPart,
  path: string,
  publicWire = false,
): FidelityIssue[] {
  if (hasForeignExtensions(part))
    return [unsupported(`${path}.extensions`, "content extensions")];
  // A content-part replay state can only be a Gemini thought signature, which
  // Google requires back solely on the first functionCall part of a step, so
  // the public Chat projection omits it instead of failing the response. The
  // signed tool-call carrier is unaffected.
  if (part.type === "output_text") {
    const issues: FidelityIssue[] = [];
    if (part.annotations.some((annotation) => !publicWire || annotation.type !== "url_citation"))
      issues.push(unsupported(`${path}.annotations`, "annotations"));
    // Token logprobs have an exact Chat carrier when the verbatim OpenAI
    // object rode along in the dialect extension, or when every token has
    // Chat's entry shape.
    if (part.logprobs !== undefined && part.logprobs.length > 0 && chatLogprobs(part) === undefined && chatLogprobsFromTokens(part.logprobs) === undefined)
      issues.push(unsupported(`${path}.logprobs`, "logprobs"));
    return issues;
  }
  if (part.type === "refusal") return [];
  if (part.type === "reasoning_text") return [];
  return [
    unsupported(
      path,
      part.type,
      "Chat has no corresponding content-part field",
    ),
  ];
}

export function itemProjectionIssues(item: OutputItem, path: string, publicWire = false): FidelityIssue[] {
  const issues: FidelityIssue[] = [];
  if (publicWire && item.type === "web_search_call") {
    // The query-count marker is for billing, not client replay.
    const google = item.extensions?.["google.gemini"];
    if (hasExtensions(item) && !(google?.toolType === "GOOGLE_SEARCH_WEB"
      && Object.keys(google).length === 1 && Object.keys(item.extensions ?? {}).length === 1))
      issues.push(unsupported(`${path}.extensions`, "item extensions"));
    return issues;
  }
  if (hasExtensions(item))
    issues.push(unsupported(`${path}.extensions`, "item extensions"));
  if (publicWire && item.type === "custom_tool_call") {
    if (item.namespace !== undefined || namesCaller(item))
      issues.push(unsupported(path, "custom call metadata"));
    issues.push(...stateIssue(item.providerState, `${path}.providerState`, "custom replay state", []));
    return issues;
  }
  if (item.type === "reasoning") {
    const contentText = item.content.map((part) => part.text).join("");
    const summaryText = item.summary.map((part) => part.text).join("");
    if (item.encryptedContent !== undefined) {
      issues.push({
        ...unsupported(
          `${path}.encryptedContent`,
          "encrypted reasoning replay state",
          "Chat has no lossless carrier for encrypted Responses reasoning",
        ),
        code: "gateway.fidelity.encrypted_reasoning_projection",
      });
    }
    if (contentText !== "" && summaryText !== "") {
      issues.push(
        unsupported(
          `${path}.summary`,
          "simultaneous reasoning content and summary",
          "Chat has one reasoning-content lane and cannot preserve two distinct reasoning representations",
        ),
      );
    }
    issues.push(
      ...stateIssue(
        item.providerState,
        `${path}.providerState`,
        "reasoning replay state",
        ["anthropic.thinking", "minimax.thinking"],
      ),
    );
    item.content.forEach((part, index) =>
      issues.push(
        ...contentPartProjectionIssues(part, `${path}.content[${index}]`),
      ),
    );
    return issues;
  }
  if (item.type === "message" && item.role === "assistant") {
    if (item.name !== undefined)
      issues.push(unsupported(`${path}.name`, "assistant message name"));
    if (typeof item.content !== "string") {
      let hasText = false;
      let hasRefusal = false;
      item.content.forEach((part, index) =>
        issues.push(
          ...contentPartProjectionIssues(part, `${path}.content[${index}]`, publicWire),
        ),
      );
      for (const part of item.content) {
        hasText ||= part.type === "output_text";
        hasRefusal ||= part.type === "refusal";
      }
      if (hasText && hasRefusal)
        issues.push(
          unsupported(
            `${path}.content`,
            "interleaved text/refusal",
            "Chat has separate text and refusal lanes and cannot preserve their order",
          ),
        );
    }
    return issues;
  }
  if (item.type === "function_call") {
    if (item.namespace !== undefined || namesCaller(item))
      issues.push(unsupported(path, "function call metadata"));
    issues.push(
      ...stateIssue(
        item.providerState,
        `${path}.providerState`,
        "function call replay state",
        ["google.thought_signature"],
      ),
    );
    return issues;
  }
  issues.push(
    unsupported(
      path,
      item.type,
      "flat ChatResponse has no corresponding item field",
    ),
  );
  return issues;
}

export function chatProjectionIssues(
  response: CanonicalResponse,
  publicWire = false,
  /** The chunks were already sent in the order they arrived, so text after a tool call and plain reasoning after text kept their place. */
  streamed = false,
): FidelityIssue[] {
  const issues: FidelityIssue[] = [];
  if (response.termination?.reason === "pause")
    issues.push(
      unsupported(
        "$.responses[0].termination",
        "provider pause",
        "Chat finishReason has no continuation/pause carrier",
      ),
    );
  if (response.error != null)
    issues.push(
      unsupported(
        "$.responses[0].error",
        "response error",
        "ChatResponse has no error object carrier",
      ),
    );
  let lane = 0;
  let signedReasoningItems = 0;
  const searched = response.output.some((item) => item.type === "web_search_call" && item.status === "completed");
  response.output.forEach((item, outputIndex) => {
    const path = `$.responses[0].output[${outputIndex}]`;
    if (item.type === "reasoning") {
      const plain = item.summary.length === 0 && item.encryptedContent === undefined && item.providerState === undefined;
      if (lane > 0 && !(streamed && plain))
        issues.push({
          path,
          feature: "interleaved reasoning",
          fidelity: "unsupported",
          reason:
            "flat ChatResponse cannot retain reasoning after visible output",
        });
      issues.push(...itemProjectionIssues(item, path, publicWire));
      if (item.providerState?.[0]?.type === "anthropic.thinking" || item.providerState?.[0]?.type === "minimax.thinking" || item.providerState?.[0]?.type === "bedrock.reasoning")
        signedReasoningItems += 1;
      return;
    }
    if (item.type === "message" && item.role === "assistant") {
      if (lane > 1 && !streamed)
        issues.push({
          path,
          feature: "message after tool call",
          fidelity: "unsupported",
        });
      lane = 1;
      if (publicWire && !searched && typeof item.content !== "string" && item.content.some((part) =>
        part.type === "output_text" && part.annotations.some((annotation) => annotation.type === "url_citation"))) {
        issues.push(unsupported(path, "URL citation without a completed hosted search"));
      }
      issues.push(...itemProjectionIssues(item, path, publicWire));
      return;
    }
    if (item.type === "function_call" || (publicWire && item.type === "custom_tool_call")) {
      lane = 2;
      issues.push(...itemProjectionIssues(item, path, publicWire));
      return;
    }
    if (publicWire && item.type === "web_search_call" && item.status !== "completed" && item.status !== "failed")
      issues.push(unsupported(path, "unfinished web search"));
    issues.push(...itemProjectionIssues(item, path, publicWire));
  });
  if (signedReasoningItems > 1) {
    issues.push(
      unsupported(
        "$.responses[0].output",
        "multiple reasoning signatures",
        "ChatResponse has one reasoningSignature slot",
      ),
    );
  }
  return issues;
}
