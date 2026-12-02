import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "vitest";

import {
  ONE_SHOT_MARKER,
  ONE_SHOT_PROMPT,
  REPLAY_FIRST_PROMPT,
  REPLAY_MARKER,
  REPLAY_QUESTION,
} from "../config/markers.ts";
import {
  continuationBody,
  firstReplayBody,
  oneShotBody,
  secondReplayBody,
} from "../scenarios/bodies.ts";
import {
  continuationLossBody,
  continuationSeedBody,
} from "../scenarios/continuation-loss.ts";
import { faultRequestBody } from "../scenarios/fault.ts";

// grok-4.7 answered these wordings in QA's probes and refused echo-style
// ones, so a change here needs a new probe before a live record.
const PROBED = {
  oneShot:
    "Which identifier appears in this message: AA_MATRIX_ONE_SHOT_419? Answer in one short sentence. Do not call tools.",
  replayFirst:
    "Some context for later in this conversation: the project codename is violet-731. Acknowledge briefly.",
  replayQuestion:
    "What is the project codename I mentioned earlier? Answer in one short sentence.",
};

test("the canary prompts are the wordings probed on grok-4.7", () => {
  assert.equal(ONE_SHOT_PROMPT, PROBED.oneShot);
  assert.equal(REPLAY_FIRST_PROMPT, PROBED.replayFirst);
  assert.equal(REPLAY_QUESTION, PROBED.replayQuestion);
});

test("every wire's canary bodies send the probed prompts", () => {
  for (const protocol of [
    "responses",
    "chat-completions",
    "messages",
  ] as const) {
    const cell = { protocol, slug: "x-ai/grok-4.7" };
    assert.ok(JSON.stringify(oneShotBody(cell)).includes(PROBED.oneShot));
    assert.ok(
      JSON.stringify(firstReplayBody(cell)).includes(PROBED.replayFirst),
    );
    const second = JSON.stringify(secondReplayBody(cell, undefined));
    assert.ok(second.includes(PROBED.replayFirst), protocol);
    assert.ok(second.includes(PROBED.replayQuestion), protocol);
  }
});

test("the continuation, fault and continuation-loss bodies send the probed prompts", () => {
  assert.ok(
    JSON.stringify(
      continuationBody({ protocol: "responses", slug: "x-ai/grok-4.7" }),
    ).includes(PROBED.replayFirst),
  );
  for (const protocol of ["responses", "chat-completions", "messages"]) {
    assert.ok(
      JSON.stringify(
        faultRequestBody(
          protocol,
          "x-ai/grok-4.7",
          "AA_ROUTER_FAULT:x:1:n",
          false,
        ),
      ).includes(PROBED.oneShot),
      protocol,
    );
    assert.ok(
      JSON.stringify(continuationSeedBody(protocol, "x-ai/grok-4.7")).includes(
        PROBED.oneShot,
      ),
      protocol,
    );
    assert.ok(
      JSON.stringify(
        continuationLossBody(protocol, "x-ai/grok-4.7", "call_1"),
      ).includes(PROBED.oneShot),
      protocol,
    );
  }
});

test("the Stirrup driver hand-copies the same prompts", async () => {
  const driver = await readFile(
    new URL("../clients/stirrup-live-matrix.py", import.meta.url),
    "utf8",
  );
  const asPython = (prompt: string) =>
    prompt
      .replace(ONE_SHOT_MARKER, "{ONE_SHOT_MARKER}")
      .replace(REPLAY_MARKER, "{REPLAY_MARKER}");
  for (const prompt of Object.values(PROBED)) {
    assert.ok(driver.includes(asPython(prompt)), prompt);
  }
});
