import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../clients/types.ts";

export const CAPTURE_PLAN_ENV = "ENDPOINT_RECORDER_CAPTURE_PLAN";

/** The same basic request is used by capture and offline dependency selection. */
export function basicCaptureBody(
  wire: string,
  model: string,
  parameters: Record<string, unknown>,
): Record<string, unknown> {
  const prompt = "Reply with READY.";
  if (wire === "chat-completions")
    return captureBody(
      wire,
      {
        model,
        messages: [{ role: "user", content: prompt }],
        max_completion_tokens: 2048,
      },
      parameters,
    );
  if (wire === "responses")
    return captureBody(
      wire,
      { model, input: prompt, max_output_tokens: 2048 },
      parameters,
    );
  if (Object.keys(parameters).length) throw new Error("unsupported-assignment");
  if (wire === "messages")
    return {
      model,
      messages: [{ role: "user", content: prompt }],
      max_tokens: 2048,
    };
  if (wire === "generate-content")
    return {
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: 2048 },
    };
  throw new Error("unsupported-wire");
}

export function captureBody(
  wire: string,
  body: Record<string, unknown>,
  parameters: unknown,
) {
  if (!isRecord(parameters))
    throw new Error("capture parameters must be an object");
  const result = { ...body };
  delete result.reasoning;
  delete result.reasoning_effort;
  delete result.include;
  for (const [id, atom] of Object.entries(parameters)) {
    if (!isRecord(atom) || atom.state !== "explicit")
      throw new Error(
        `cannot capture parameter ${id}: expected explicit state`,
      );
    const value = atom.value;
    if (id === "reasoning.effort" && wire === "chat-completions") {
      result.reasoning_effort = value;
    } else if (
      wire === "responses" &&
      ["reasoning.effort", "reasoning.context", "reasoning.summary"].includes(
        id,
      )
    ) {
      const key = id.slice("reasoning.".length);
      result.reasoning = {
        ...(isRecord(result.reasoning) ? result.reasoning : {}),
        [key]: value,
      };
    } else if (
      wire === "responses" &&
      id === "continuation.provider-state-kind" &&
      value === "encrypted-reasoning"
    ) {
      result.include = ["reasoning.encrypted_content"];
    } else if (
      wire === "responses" &&
      id === "include" &&
      Array.isArray(value)
    ) {
      result.include = value;
    } else {
      throw new Error(`cannot capture parameter ${id} on ${wire}`);
    }
  }
  return result;
}

/** Evidence comes only from an actual provider-bound body, never catalogue metadata. */
export function sentParameters(wire: string, body: unknown) {
  if (!isRecord(body)) return undefined;
  const fields =
    wire === "responses"
      ? ["reasoning", "include"]
      : wire === "chat-completions"
        ? ["reasoning_effort", "reasoning"]
        : wire === "messages"
          ? ["thinking"]
          : wire === "generate-content"
            ? ["generationConfig"]
            : [];
  return Object.fromEntries(
    fields
      .filter((key) => Object.hasOwn(body, key))
      .map((key) => [key, body[key]]),
  );
}

export function validateSentParameters(
  wire: string,
  body: unknown,
  parameters: unknown,
) {
  const expected = sentParameters(wire, captureBody(wire, {}, parameters));
  const actual = sentParameters(wire, body);
  const compared = structuredClone(actual);
  // The output cap is independently body-bound and priced, not a thinking
  // parameter. Keep it in the observed evidence nonetheless.
  if (wire === "generate-content" && isRecord(compared?.generationConfig)) {
    delete compared.generationConfig.maxOutputTokens;
    if (Object.keys(compared.generationConfig).length === 0)
      delete compared.generationConfig;
  }
  if (!isDeepStrictEqual(expected, compared))
    throw new Error(
      `provider-bound capture parameters changed: expected ${JSON.stringify(expected)}, sent ${JSON.stringify(actual)}`,
    );
  return actual;
}
