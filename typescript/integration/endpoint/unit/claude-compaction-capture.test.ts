import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { executeCell } from "../clients/index.ts";
import { claudeCompactionDiagnostics } from "../clients/claude-session-diagnostics.ts";
import { buildMatrix } from "../matrix/cells.ts";
import { fixtureValue } from "./fixture-values.ts";

test("mocked compaction metadata survives client-home cleanup only on failure", async () => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "aa-router-compaction-"));
  const client = join(temporaryRoot, "fake-claude.mjs");
  await writeFile(
    client,
    `#!/usr/bin/env node
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const session = args[args.indexOf("--session-id") + 1] ?? args[args.indexOf("--resume") + 1];
if (args.includes("--session-id")) {
  const directory = join(process.env.CLAUDE_CONFIG_DIR, "projects", "fixture");
  mkdirSync(directory, { recursive: true });
  appendFileSync(join(directory, "session.jsonl"), JSON.stringify({ type: "user", uuid: "11111111-1111-4111-8111-111111111111", sessionId: session, message: { content: "seed" } }) + "\\n");
}
console.log(JSON.stringify({ type: "result", is_error: false }));
`,
  );
  await chmod(client, 0o700);
  const cell = fixtureValue(
    (await buildMatrix()).find(
      (candidate) =>
        candidate.client === "claude-cli" &&
        candidate.fidelity === "strict" &&
        candidate.scenario === "agent-native-compaction" &&
        candidate.static_limitation === undefined,
    ),
  );
  try {
    await assert.rejects(
      executeCell(cell, {
        apiKey: "test-key",
        baseUrl: "http://127.0.0.1:8787",
        claudeBin: client,
        codexBin: "codex",
        compactionSeedRepetitions: { "claude-cli": [1] },
        contextWindow: 64_000,
        copilotBin: "copilot",
        mockReplayDiagnostics: true,
        requestHeaders: { authorization: "Bearer test-key" },
        stirrupPython: "python",
        temporaryRoot,
      }),
      (error) => {
        if (!(error instanceof Error)) return false;
        const diagnostics = claudeCompactionDiagnostics(error);
        assert.equal(
          error.message,
          "Claude Code did not complete the required tool turn",
        );
        assert.deepEqual(
          fixtureValue(diagnostics).snapshots.map(
            (snapshot) => snapshot.phase.kind,
          ),
          ["seed", "failure"],
        );
        assert.equal(
          fixtureValue(diagnostics).snapshots[0].files[0].records[0].type,
          "user",
        );
        return true;
      },
    );
    assert.deepEqual(await readdir(temporaryRoot), ["fake-claude.mjs"]);
  } finally {
    await rm(temporaryRoot, { force: true, recursive: true });
  }
});
