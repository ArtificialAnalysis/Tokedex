// The recording cover the shipped catalogue derives: the frozen native
// coordinates retained public workflows keep. Compaction keys are in
// recording-cover-shipped-compaction.test.ts, so the two catalogue-wide
// proposals run side by side.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "vitest";

import { readCatalogue } from "../config/catalogue.ts";
import { recordingCoverPolicy } from "../mock/recording-cover-policy.ts";

test("retained public workflows require their frozen native recording coordinates", async () => {
  const source = structuredClone(readCatalogue());
  const data = JSON.parse(
    await readFile(
      new URL("../mock/recording-cover-data.json", import.meta.url),
      "utf8",
    ),
  );
  const frozenRequired: string[][] = JSON.parse(
    await readFile(
      new URL("../mock/recording-cover-required.json", import.meta.url),
      "utf8",
    ),
  );
  const publicModel = "google/gemini-3.5-flash-lite";
  const nativeModel = "gemini-3.5-flash-lite";
  const keys = [
    "agent-post-tool",
    "agent-tool",
    "transcript-replay-turn1",
    "transcript-replay-turn2",
  ];
  const required = recordingCoverPolicy(source, data, []).required;
  for (const key of keys) {
    const native = ["google", "generate-content", key, nativeModel];
    assert.ok(
      frozenRequired.some(
        (entry) => JSON.stringify(entry) === JSON.stringify(native),
      ),
    );
    assert.ok(
      required.includes(JSON.stringify(native)),
      `required native ${key}`,
    );
    assert.ok(
      !required.includes(
        JSON.stringify(["google", "generate-content", key, publicModel]),
      ),
    );
  }
  // Native identities do not select public workflows: removing the public
  // selector must remove these requirements even when native rows stay put.
  for (const group of source.compiled.deploymentGroups)
    if (group.publicModelId === publicModel) group.publicModelId = nativeModel;
  const retired = recordingCoverPolicy(source, data, []).required;
  for (const key of keys)
    assert.ok(
      !retired.includes(
        JSON.stringify(["google", "generate-content", key, nativeModel]),
      ),
    );
});
