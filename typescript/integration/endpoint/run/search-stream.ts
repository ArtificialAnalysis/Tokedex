import { isRecord } from "../clients/types.ts";

type Frame = Record<string, unknown>;

// Both the translated answer and the native billing observation require
// complete frames. Keep this reader independent of the agent clients.
export function searchStream(text: string) {
  const frames: Frame[] = [];
  let done = false;
  for (const frame of text.split(/\r?\n\r?\n/u)) {
    if (/^event:\s*error\s*$/mu.test(frame)) return;
    // U+2028 and U+2029 in JSON strings are not SSE line delimiters.
    const data = frame
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.replace(/^data: ?/u, ""))
      .join("\n");
    if (!data) continue;
    if (done) return;
    if (data === "[DONE]") {
      done = true;
      continue;
    }
    const value: unknown = JSON.parse(data);
    if (
      !isRecord(value) ||
      value.error ||
      [
        "error",
        "response.error",
        "response.failed",
        "response.incomplete",
      ].includes(String(value.type))
    )
      return;
    frames.push(value);
  }
  return { frames, done };
}

export function messageBlocks(frames: Frame[]) {
  const content: Frame[] = [];
  // The empty input at block start is a placeholder. Only that block's
  // stop commits its arguments, even when the whole message has ended.
  const pending = new Map<number, string>();
  for (const { type, index, content_block, delta } of frames) {
    if (type === "content_block_start") {
      if (index !== content.length || !isRecord(content_block)) return;
      content.push(content_block);
      pending.set(index, "");
      continue;
    }
    if (type !== "content_block_delta" && type !== "content_block_stop")
      continue;
    if (typeof index !== "number") return;
    const partial = pending.get(index);
    if (partial === undefined) return;
    const block = content[index]!;
    if (type === "content_block_stop") {
      if (partial !== "") block.input = JSON.parse(partial);
      pending.delete(index);
      continue;
    }
    if (!isRecord(delta)) return;
    if (delta.type === "text_delta" && typeof delta.text === "string")
      block.text =
        (typeof block.text === "string" ? block.text : "") + delta.text;
    if (delta.type === "input_json_delta") {
      if (typeof delta.partial_json !== "string") return;
      pending.set(index, partial + delta.partial_json);
    }
    if (delta.type === "citations_delta")
      block.citations = [
        ...(Array.isArray(block.citations)
          ? block.citations.filter(isRecord)
          : []),
        delta.citation,
      ];
  }
  return pending.size === 0 ? content : undefined;
}
