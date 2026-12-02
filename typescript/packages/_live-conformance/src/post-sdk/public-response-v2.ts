import type {
  PostSdkReviewedClientDialectV2,
  PostSdkSupportedProviderDialectV2,
} from "./offline-public-text-stream-inventory-v2.js";

/** Minimal fixture facts needed to validate a projected public response. */
export interface PublicGatewayResponseCellV2 {
  readonly providerDialectId: PostSdkSupportedProviderDialectV2;
  readonly clientDialectId?: PostSdkReviewedClientDialectV2;
  readonly stream: boolean;
}

type RecordValue = Readonly<Record<string, unknown>>;

function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function clientDialectIdForCell(cell: PublicGatewayResponseCellV2): string {
  return cell.clientDialectId ?? cell.providerDialectId;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function usage(value: unknown, names: readonly string[], total?: string): boolean {
  const body = record(value);
  if (body === undefined || !names.every((name) => count(body[name]))) return false;
  return total === undefined || body[total] === (body[names[0]!] as number) + (body[names[1]!] as number);
}

function googleUsage(value: unknown): boolean {
  const body = record(value);
  if (body === undefined || !count(body.promptTokenCount) || !count(body.candidatesTokenCount) || !count(body.totalTokenCount)) return false;
  const optional = ["toolUsePromptTokenCount", "thoughtsTokenCount"] as const;
  if (!optional.every((name) => body[name] === undefined || count(body[name]))) return false;
  return body.totalTokenCount === (body.promptTokenCount as number) + (body.candidatesTokenCount as number) + optional.reduce((sum, name) => sum + (body[name] as number | undefined ?? 0), 0);
}

function visibleGoogleText(body: RecordValue | undefined): boolean {
  return (body?.candidates as readonly unknown[] | undefined)?.some((candidateValue) => {
    const candidate = record(candidateValue);
    return (record(candidate?.content)?.parts as readonly unknown[] | undefined)?.some((partValue) => {
      const part = record(partValue);
      return part?.thought !== true && nonEmpty(part?.text);
    }) === true;
  }) === true;
}

function frames(wire: string): readonly Readonly<{ event: string; data: unknown }>[] {
  const output: Array<{ event: string; data: unknown }> = [];
  for (const section of wire.split("\n\n")) {
    if (section.length === 0) continue;
    const event = section.split("\n").find((line) => line.startsWith("event: "))?.slice(7) ?? "";
    const data = section.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
    if (data === undefined) throw new Error("public stream is malformed");
    if (event === "error") throw new Error("public stream contains an explicit error event");
    if (data === "[DONE]") output.push({ event, data });
    else {
      try { output.push({ event, data: JSON.parse(data) }); }
      catch { throw new Error("public stream is malformed"); }
    }
  }
  return output;
}

function requirePublic(condition: boolean): void {
  if (!condition) throw new Error("public response omitted required completion semantics");
}

function expectedText(texts: readonly string[], value: string | undefined): boolean {
  return value === undefined || (texts.length === 1 && texts[0] === value);
}

function assertBuffered(cell: PublicGatewayResponseCellV2, wire: string, expected: string | undefined): void {
  const clientDialectId = clientDialectIdForCell(cell);
  let body: RecordValue | undefined;
  try { body = record(JSON.parse(wire)); }
  catch { throw new Error("public buffered response is malformed"); }
  if (body === undefined) throw new Error("public buffered response is malformed");
  if (clientDialectId === "openai.chat-completions") {
    const choices = body.choices as readonly unknown[] | undefined;
    const texts = choices?.flatMap((value) => {
      const choice = record(value);
      const text = record(choice?.message)?.content;
      return nonEmpty(text) && choice?.finish_reason === "stop" ? [text] : [];
    }) ?? [];
    requirePublic(texts.length > 0 && expectedText(texts, expected) && usage(body.usage, ["prompt_tokens", "completion_tokens"], "total_tokens"));
    return;
  }
  if (clientDialectId === "openai.responses") {
    const output = body.output as readonly unknown[] | undefined;
    const texts = output?.flatMap((itemValue) => {
      const item = record(itemValue);
      if (item?.type !== "message") return [];
      return (item.content as readonly unknown[] | undefined)?.flatMap((contentValue) => {
        const content = record(contentValue);
        return content?.type === "output_text" && nonEmpty(content?.text) ? [content.text] : [];
      }) ?? [];
    }) ?? [];
    requirePublic(body.status === "completed" && texts.length > 0 && expectedText(texts, expected) && usage(body.usage, ["input_tokens", "output_tokens"], "total_tokens"));
    return;
  }
  if (clientDialectId === "anthropic.messages") {
    const texts = (body.content as readonly unknown[] | undefined)?.flatMap((contentValue) => {
      const content = record(contentValue);
      return content?.type === "text" && nonEmpty(content?.text) ? [content.text] : [];
    }) ?? [];
    requirePublic(body.stop_reason === "end_turn" && texts.length > 0 && expectedText(texts, expected) && usage(body.usage, ["input_tokens", "output_tokens"]));
    return;
  }
  const texts = (body.candidates as readonly unknown[] | undefined)?.flatMap((value) => {
    const parts = record(record(value)?.content)?.parts as readonly unknown[] | undefined;
    return parts?.flatMap((partValue) => {
      const part = record(partValue);
      return part?.thought !== true && nonEmpty(part?.text) ? [part.text] : [];
    }) ?? [];
  }) ?? [];
  requirePublic((body.candidates as readonly unknown[] | undefined)?.some((value) => record(value)?.finishReason === "STOP") === true
    && texts.length > 0 && expectedText(texts, expected) && googleUsage(body.usageMetadata));
}

function assertExpectedStreamText(texts: readonly string[], expected: string | undefined): void {
  if (expected !== undefined) requirePublic(texts.join("") === expected);
}

function assertStreamed(cell: PublicGatewayResponseCellV2, wire: string, expected: string | undefined): void {
  const clientDialectId = clientDialectIdForCell(cell);
  const stream = frames(wire);
  const data = stream.map(({ data }) => record(data));
  if (clientDialectId === "openai.chat-completions") {
    const texts = data.flatMap((body) => (body?.choices as readonly unknown[] | undefined)?.flatMap((value) => {
      const text = record(record(value)?.delta)?.content;
      return nonEmpty(text) ? [text] : [];
    }) ?? []);
    const firstText = data.findIndex((body) => (body?.choices as readonly unknown[] | undefined)?.some((value) => nonEmpty(record(record(value)?.delta)?.content)) === true);
    const terminal = data.findIndex((body) => (body?.choices as readonly unknown[] | undefined)?.some((value) => record(value)?.finish_reason === "stop") === true);
    const done = stream.findIndex(({ data: value }) => value === "[DONE]");
    requirePublic(firstText >= 0 && terminal >= firstText && done >= terminal && data.some((body) => usage(body?.usage, ["prompt_tokens", "completion_tokens"], "total_tokens")));
    assertExpectedStreamText(texts, expected);
    return;
  }
  if (clientDialectId === "openai.responses") {
    const texts = stream.flatMap(({ event, data: value }) => (
      event === "response.output_text.delta" && nonEmpty(record(value)?.delta) ? [record(value)!.delta as string] : []
    ));
    const firstText = stream.findIndex(({ event, data: value }) => event === "response.output_text.delta" && nonEmpty(record(value)?.delta));
    const terminal = stream.findIndex(({ event, data: value }) => event === "response.completed" && record(record(value)?.response)?.status === "completed" && usage(record(value)?.response && record(record(value)?.response)?.usage, ["input_tokens", "output_tokens"], "total_tokens"));
    requirePublic(firstText >= 0 && terminal >= firstText);
    assertExpectedStreamText(texts, expected);
    return;
  }
  if (clientDialectId === "anthropic.messages") {
    const texts = stream.flatMap(({ event, data: value }) => {
      const delta = record(record(value)?.delta);
      return event === "content_block_delta" && delta?.type === "text_delta" && nonEmpty(delta.text) ? [delta.text] : [];
    });
    const start = stream.findIndex(({ event, data: value }) => event === "message_start" && usage(record(record(value)?.message)?.usage, ["input_tokens", "output_tokens"]));
    const firstText = stream.findIndex(({ event, data: value }) => event === "content_block_delta" && record(record(value)?.delta)?.type === "text_delta" && nonEmpty(record(record(value)?.delta)?.text));
    const terminal = stream.findIndex(({ event, data: value }) => event === "message_delta" && record(record(value)?.delta)?.stop_reason === "end_turn" && usage(record(value)?.usage, ["output_tokens"]));
    const stop = stream.findIndex(({ event }) => event === "message_stop");
    requirePublic(
      start >= 0
        && firstText >= start
        && terminal >= firstText
        && stop >= terminal
        // `[DONE]` is an OpenAI stream control frame, never an Anthropic
        // Messages frame. Only reject it as an exact frame: assistant text
        // containing those characters remains valid client-visible content.
        && !stream.some(({ data: value }) => value === "[DONE]"),
    );
    assertExpectedStreamText(texts, expected);
    return;
  }
  const firstText = data.findIndex((body) => visibleGoogleText(body));
  const terminal = data.findIndex((body) => (body?.candidates as readonly unknown[] | undefined)?.some((value) => record(value)?.finishReason === "STOP") === true && googleUsage(body?.usageMetadata));
  requirePublic(firstText >= 0 && terminal >= firstText);
  assertExpectedStreamText(data.flatMap((body) => (body?.candidates as readonly unknown[] | undefined)?.flatMap((value) => {
    const parts = record(record(value)?.content)?.parts as readonly unknown[] | undefined;
    return parts?.flatMap((partValue) => {
      const part = record(partValue);
      return part?.thought !== true && nonEmpty(part?.text) ? [part.text] : [];
    }) ?? [];
  }) ?? []), expected);
}

/** Validates dialect public output, optionally against a test fixture's visible text. */
export function assertPublicGatewayResponseV2(cell: PublicGatewayResponseCellV2, wire: string, expectedText?: string): void {
  if (wire.length === 0) throw new Error("public response is empty");
  if (cell.stream) assertStreamed(cell, wire, expectedText);
  else assertBuffered(cell, wire, expectedText);
}
