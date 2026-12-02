import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test } from "vitest";

import {
  codexCompactions,
  codexTruncatedToolOutput,
  compactionGuardFailure,
  rolloutCompactions,
  rolloutTruncation,
  watchCompactions,
} from "../clients/codex-rollout.ts";

// The record shapes codex-cli 0.152.0 writes to its session rollout.
const usage = (input: number, total: number) =>
  JSON.stringify({
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: { input_tokens: input, total_tokens: total },
        model_context_window: 15_200,
      },
    },
  });
const compacted = JSON.stringify({
  type: "compacted",
  payload: { message: "summary", replacement_history: [] },
});

// A seed turn, the compaction before the tool turn, then the compaction
// before the tool turn's follow-up: each sampling and each summarization
// request reports usage, and each compaction is followed by Codex's
// estimate of what it kept.
const UNSETTLED = [
  usage(20_427, 20_429),
  usage(16_369, 16_371),
  compacted,
  usage(0, 12_637),
  usage(20_579, 20_587),
  usage(16_666, 16_674),
  compacted,
  usage(0, 17_595),
  '{"type":"event_msg","payload":{"type":"token_co',
].join("\n");

test("a rollout's compactions read as the usage before and Codex's estimate after", () => {
  assert.deepEqual(rolloutCompactions(UNSETTLED), [
    { before_tokens: 20_429, after_tokens: 12_637 },
    { before_tokens: 20_587, after_tokens: 17_595 },
  ]);
});

test("the guard names the first compaction that leaves the threshold or more", () => {
  const compactions = rolloutCompactions(UNSETTLED);
  assert.equal(
    compactionGuardFailure(compactions, 8_800),
    "Codex post-compaction estimate 12637 ≥ threshold 8800 (compaction 1, from 20429)",
  );
  assert.equal(compactionGuardFailure(compactions, 18_000), undefined);
  const settledThree = [1, 2, 3].map(() => ({
    before_tokens: 20_000,
    after_tokens: 9_000,
  }));
  assert.equal(
    compactionGuardFailure(settledThree, 14_000),
    "Codex compacted 3 times; a settled session compacts at most 2",
  );
  assert.equal(
    compactionGuardFailure([{ before_tokens: 21_000, after_tokens: null }], 1),
    undefined,
  );
});

test("the watcher stops a running session once it compacts more than a settled one", async () => {
  const home = await mkdtemp(join(tmpdir(), "codex-rollout-"));
  onTestFinished(() => rm(home, { force: true, recursive: true }));
  const day = join(home, "sessions", "2026", "09", "26");
  await mkdir(day, { recursive: true });
  const rollout = join(day, "rollout-2026-09-26T00-00-00-thread.jsonl");
  const turn = `${usage(20_579, 20_587)}\n${compacted}\n${usage(0, 17_595)}\n`;
  await writeFile(rollout, turn + turn);
  const watch = watchCompactions(home);
  onTestFinished(watch.stop);
  await new Promise((resolveWait) => setTimeout(resolveWait, 600));
  // Two compactions, unsettled or not, can still end in a refusal the cell
  // expects, so the watcher lets the client run.
  assert.equal(watch.signal.aborted, false);
  await appendFile(rollout, turn);
  await new Promise((resolveWait) => setTimeout(resolveWait, 600));
  assert.equal(watch.signal.aborted, true);
  assert.equal((await codexCompactions(home)).length, 3);
});

test("a tool output Codex cut short is read from the rollout, in either call shape", async () => {
  const output = (type: string, value: unknown) =>
    JSON.stringify({
      type: "response_item",
      payload: { type, call_id: "call_1", output: value },
    });
  // A function call's output is text; a code-mode call's is a list of parts.
  const functionCut = output(
    "function_call_output",
    "Original token count: 12350\nOutput:\nWarning: truncated output (original token count: 12350)\nTotal output lines: 1\n\ncontext-filler-731",
  );
  const codeModeCut = output("custom_tool_call_output", [
    { type: "input_text", text: "Script completed\nOutput:\n" },
    {
      type: "input_text",
      text: "Warning: truncated output (original token count: 12000)\nTotal output lines: 1\n\ncontext-filler-731",
    },
  ]);
  const whole = output("function_call_output", "Output:\ncontext-filler-731");
  // The warning inside the model's own message is not a cut tool output.
  const quoted = JSON.stringify({
    type: "response_item",
    payload: {
      type: "message",
      content: [
        {
          type: "output_text",
          text: "truncated output (original token count: 5)",
        },
      ],
    },
  });
  assert.equal(rolloutTruncation([whole, functionCut].join("\n")), 12_350);
  assert.equal(rolloutTruncation(codeModeCut), 12_000);
  assert.equal(
    rolloutTruncation([whole, quoted, "{not json"].join("\n")),
    undefined,
  );

  const home = await mkdtemp(join(tmpdir(), "codex-truncation-"));
  try {
    assert.equal(await codexTruncatedToolOutput(home), undefined);
    const day = join(home, "sessions", "2026", "09", "28");
    await mkdir(day, { recursive: true });
    await writeFile(
      join(day, "rollout-2026-09-28T00-00-00-a.jsonl"),
      `${whole}\n`,
    );
    assert.equal(await codexTruncatedToolOutput(home), undefined);
    await appendFile(
      join(day, "rollout-2026-09-28T00-00-00-a.jsonl"),
      `${codeModeCut}\n`,
    );
    assert.equal(await codexTruncatedToolOutput(home), 12_000);
  } finally {
    await rm(home, { force: true, recursive: true });
  }
});
