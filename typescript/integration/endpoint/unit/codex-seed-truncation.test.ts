import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { executeCell } from "../clients/index.ts";
import { buildMatrix } from "../matrix/cells.ts";
import { errorDetails } from "../report/classify.ts";
import { failureClassification } from "../run/run.ts";
import { fixtureValue } from "./fixture-values.ts";

/**
 * A fake Codex whose seed turn reads the padding, recording the read in its
 * rollout as codex-cli 0.152.0 does, cut short when `truncated`. Its resume
 * turn completes without compacting. Every invocation is logged.
 */
async function fakeCodex(root: string, truncated: boolean) {
  const client = join(root, "fake-codex.mjs");
  const log = join(root, "invocations.log");
  await writeFile(log, "");
  const output = truncated
    ? "Output:\nWarning: truncated output (original token count: 12000)\nTotal output lines: 1\n\ncontext-filler-731 "
    : "Output:\ncontext-filler-731 ";
  await writeFile(
    client,
    `#!/usr/bin/env node
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const log = ${JSON.stringify(log)};
const resuming = process.argv.includes("resume");
appendFileSync(log, (resuming ? "resume" : "seed") + "\\n");
if (!resuming) {
  const sessions = join(process.env.CODEX_HOME, "sessions", "2026", "09", "28");
  mkdirSync(sessions, { recursive: true });
  appendFileSync(join(sessions, "rollout-2026-09-28T00-00-00-seed.jsonl"), JSON.stringify({
    type: "response_item",
    payload: { type: "function_call_output", call_id: "call_1", output: ${JSON.stringify(output)} },
  }) + "\\n");
  console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-1" }));
}
console.log(JSON.stringify({ type: "turn.started" }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "READY" } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 9000, cached_input_tokens: 0, output_tokens: 1 } }));
process.exit(0);
`,
  );
  await chmod(client, 0o700);
  return { client, log };
}

async function runSeed(truncated: boolean) {
  const root = await mkdtemp(join(tmpdir(), "aa-router-codex-seed-"));
  try {
    const { client, log } = await fakeCodex(root, truncated);
    const cell = fixtureValue(
      (await buildMatrix()).find(
        (candidate) =>
          candidate.client === "codex-cli" &&
          candidate.scenario === "agent-native-compaction" &&
          candidate.static_limitation === undefined,
      ),
    );
    let failure: unknown;
    try {
      await executeCell(cell, {
        apiKey: "test-key",
        baseUrl: "http://127.0.0.1:8787",
        claudeBin: "claude",
        codexBin: client,
        contextWindow: 32_000,
        copilotBin: "copilot",
        requestHeaders: { authorization: "Bearer test-key" },
        stirrupPython: "python",
        temporaryRoot: root,
      });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof Error, "the fake client never compacts");
    return {
      calls: (await readFile(log, "utf8")).split("\n").filter(Boolean),
      error: failure,
      message: failure.message,
    };
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

test("a Codex seed turn whose padding read was truncated fails as that, before the resume turn", async () => {
  const cut = await runSeed(true);
  assert.deepEqual(cut.calls, ["seed"]);
  assert.match(
    cut.message,
    /Codex truncated the seed turn's padding read \(original 12000 tokens\); the compaction band needs all of it/u,
  );
  // Codex cut its own tool output, so the row belongs to the client, not
  // to the gateway it reached.
  assert.equal(
    failureClassification(errorDetails(cut.error), true),
    "client_execution_failure",
  );
  // A whole read goes on to the judged turn, which fails for its own reason.
  const whole = await runSeed(false);
  assert.deepEqual(whole.calls, ["seed", "resume"]);
  assert.doesNotMatch(whole.message, /truncated/u);
});
