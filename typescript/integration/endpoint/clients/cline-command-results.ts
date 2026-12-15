import { isRecord } from "./types.ts";

/** Cline emits this batch locally and sends it as JSON on the next turn.
 * Never count a command's input or part of a failed or malformed batch. */
export function clineCommandResults(batch: unknown): string[] {
  if (!Array.isArray(batch)) return [];
  const results: string[] = [];
  for (const item of batch as unknown[]) {
    if (
      !isRecord(item) ||
      item.success !== true ||
      typeof item.result !== "string"
    )
      return [];
    results.push(item.result);
  }
  return results;
}
