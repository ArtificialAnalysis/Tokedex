import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { isRecord } from "./types.ts";

/**
 * One automatic compaction, in tokens: the largest usage Codex was reported
 * since the previous compaction (what pushed it over its limit) and Codex's
 * own estimate of the context it kept.
 */
export type CodexCompaction = {
  before_tokens: number;
  after_tokens: number | null;
};

const MAX_COMPACTIONS = 2;

/**
 * The compactions a Codex session's rollouts record. `codex exec --json`
 * reports neither compactions nor post-compaction token counts, so they come
 * from the session files under CODEX_HOME. A line Codex is still writing is
 * skipped.
 */
async function codexCompactions(codexHome: string) {
  const sessions = join(codexHome, "sessions");
  const names = await readdir(sessions, { recursive: true }).catch(
    () => [] as string[],
  );
  const compactions: CodexCompaction[] = [];
  for (const name of names
    .filter((entry) => /^rollout-.*\.jsonl$/u.test(basename(entry)))
    .sort()) {
    const text = await readFile(join(sessions, name), "utf8").catch(() => "");
    compactions.push(...rolloutCompactions(text));
  }
  return compactions;
}

function rolloutCompactions(text: string) {
  const compactions: CodexCompaction[] = [];
  let peak = 0;
  let pending: CodexCompaction | undefined;
  for (const line of text.split("\n")) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(record)) continue;
    if (record.type === "compacted") {
      pending = { before_tokens: peak, after_tokens: null };
      compactions.push(pending);
      peak = 0;
      continue;
    }
    const payload = record.payload;
    const info = isRecord(payload) ? payload.info : undefined;
    const usage = isRecord(info) ? info.last_token_usage : undefined;
    if (
      record.type !== "event_msg" ||
      !isRecord(payload) ||
      payload.type !== "token_count" ||
      !isRecord(usage)
    ) {
      continue;
    }
    const input = Number(usage.input_tokens ?? 0);
    const total = Number(usage.total_tokens ?? 0);
    if (input > 0) {
      peak = Math.max(peak, total);
    } else if (pending !== undefined && pending.after_tokens === null) {
      pending.after_tokens = total;
    }
  }
  return compactions;
}

const TRUNCATED_OUTPUT = /truncated output \(original token count: (\d+)\)/u;

/**
 * The original size, in tokens, of the first tool output Codex truncated in
 * a session's rollouts, if it truncated one. Codex records each tool output
 * it sends as a `function_call_output` or, in code mode, a
 * `custom_tool_call_output`, and marks a cut one with its own warning.
 */
async function codexTruncatedToolOutput(codexHome: string) {
  const sessions = join(codexHome, "sessions");
  const names = await readdir(sessions, { recursive: true }).catch(
    () => [] as string[],
  );
  for (const name of names
    .filter((entry) => /^rollout-.*\.jsonl$/u.test(basename(entry)))
    .sort()) {
    const text = await readFile(join(sessions, name), "utf8").catch(() => "");
    const found = rolloutTruncation(text);
    if (found !== undefined) return found;
  }
  return undefined;
}

function rolloutTruncation(text: string) {
  for (const line of text.split("\n")) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(record) || record.type !== "response_item") continue;
    const payload = record.payload;
    if (
      !isRecord(payload) ||
      (payload.type !== "function_call_output" &&
        payload.type !== "custom_tool_call_output")
    ) {
      continue;
    }
    const match = TRUNCATED_OUTPUT.exec(JSON.stringify(payload.output));
    if (match !== null) return Number(match[1]);
  }
  return undefined;
}

/**
 * Why a session's compactions cannot settle, if they cannot: a compaction
 * that leaves at least the limit behind is followed by another before the
 * next request, however long the turn runs.
 */
function compactionGuardFailure(
  compactions: readonly CodexCompaction[],
  threshold: number,
) {
  const unsettled = compactions.find(
    (compaction) =>
      compaction.after_tokens !== null && compaction.after_tokens >= threshold,
  );
  if (unsettled !== undefined) {
    return `Codex post-compaction estimate ${String(unsettled.after_tokens)} ≥ threshold ${String(threshold)} (compaction ${String(compactions.indexOf(unsettled) + 1)}, from ${String(unsettled.before_tokens)})`;
  }
  if (compactions.length > MAX_COMPACTIONS) {
    return `Codex compacted ${String(compactions.length)} times; a settled session compacts at most ${String(MAX_COMPACTIONS)}`;
  }
  return undefined;
}

const WATCH_INTERVAL_MS = 250;

/**
 * Polls a running session's compactions and aborts `signal` once it has
 * compacted more often than a settled session does. It does not stop at the
 * first unsettled estimate: a turn the gateway is about to refuse, as a
 * strict route may, has to end with that refusal.
 */
function watchCompactions(codexHome: string) {
  const controller = new AbortController();
  let reading = false;
  const timer = setInterval(() => {
    if (reading || controller.signal.aborted) return;
    reading = true;
    void codexCompactions(codexHome)
      .then((compactions) => {
        if (compactions.length > MAX_COMPACTIONS) controller.abort();
      })
      .finally(() => {
        reading = false;
      });
  }, WATCH_INTERVAL_MS);
  return {
    signal: controller.signal,
    stop: () => clearInterval(timer),
  };
}

export {
  MAX_COMPACTIONS,
  codexCompactions,
  codexTruncatedToolOutput,
  compactionGuardFailure,
  rolloutCompactions,
  rolloutTruncation,
  watchCompactions,
};
