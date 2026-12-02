import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { buildMatrix } from "../matrix/cells.ts";
import { EndpointIntegrationRun } from "../run/run.ts";
import { TARGET_CAPABILITIES } from "../targets/capabilities.ts";
import { fixtureValue } from "./fixture-values.ts";
import type { ClaudeCompactionDiagnostics as ClaudeCompactionDiagnosticsType } from "../clients/claude-session-diagnostics.ts";
import type { RouterTarget as RouterTargetType } from "../run/target.ts";

export type ClaudeCompactionDiagnostics = ClaudeCompactionDiagnosticsType;
export type RouterTarget = RouterTargetType;
export type AttemptRow = {
  boundary: string;
  classification: string;
  reason: string;
  client_compaction_diagnostics?: ClaudeCompactionDiagnostics;
};

// Exercise the subprocess -> disposable home -> error -> append-only evidence
// boundary. Only client version discovery is bypassed: this executable is a
// deterministic fixture, not an installed Claude release or a provider client.
test("Claude session diagnostics survive cleanup in failed attempt rows only", async () => {
  const root = await mkdtemp(join(tmpdir(), "aa-session-boundary-"));
  const cell = fixtureValue(
    (await buildMatrix()).find(
      (candidate) =>
        candidate.client === "claude-cli" &&
        candidate.scenario === "agent-native-compaction" &&
        candidate.static_limitation === undefined,
    ),
  );
  const target: RouterTarget = {
    baseUrl: "http://127.0.0.1:1",
    capabilities: TARGET_CAPABILITIES.worker,
    kind: "router",
    label: "diagnostic fixture",
    loopback: true,
    protocol: "router",
    source: "fixture",
    gatewayVariant: "worker",
  };
  /**
   * */
  const execute = async (
    name: string,
    success: boolean,
    diagnostics: boolean | undefined,
  ) => {
    const directory = join(root, name);
    const temporaryRoot = join(directory, "temporary");
    await mkdir(temporaryRoot, { recursive: true });
    const client = join(directory, "claude.mjs");
    await writeFile(
      client,
      `#!/usr/bin/env node
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const seed = args.includes("--session-id");
const sessionId = args[args.indexOf(seed ? "--session-id" : "--resume") + 1];
const directory = join(process.env.CLAUDE_CONFIG_DIR, "projects", "synthetic-project");
mkdirSync(directory, { recursive: true });
appendFileSync(join(directory, sessionId + ".jsonl"), JSON.stringify({
  type: seed ? "user" : "assistant",
  uuid: seed ? "11111111-1111-4111-8111-111111111111" : "22222222-2222-4222-8222-222222222222",
  sessionId,
  message: { content: seed ? "PRIVATE_SEED_BODY" : "PRIVATE_RESUME_BODY" }
}) + "\\n");
const emit = (event) => console.log(JSON.stringify(event));
if (!seed && ${success}) {
  emit({type:"system", subtype:"compact_boundary"});
  emit({type:"assistant", message:{content:[{type:"tool_use",name:"Bash",input:{command:"printf AA_MATRIX_TOOL_731"}}]}});
  emit({type:"user", message:{content:[{type:"tool_result",content:"AA_MATRIX_TOOL_731"}]}});
  emit({type:"assistant", message:{content:[{type:"text",text:"AA_MATRIX_TOOL_731: 97 is prime"}]}});
}
emit({type:"result", is_error:false});
`,
    );
    await chmod(client, 0o700);
    const run = new EndpointIntegrationRun({
      continuationCustody: "embedded",
      continuationHttpBoundary: "authenticated-entrypoint",
      apiKey: "synthetic-unused-key",
      context: {
        apiKey: "synthetic-unused-key",
        baseUrl: "http://127.0.0.1:1",
        claudeBin: client,
        codexBin: "codex",
        compactionSeedRepetitions: { "claude-cli": [1] },
        contextWindow: 64_000,
        copilotBin: "copilot",
        mockReplayDiagnostics: diagnostics,
        requestHeaders: { authorization: "Bearer synthetic-unused-key" },
        stirrupPython: "python",
        temporaryRoot,
      },
      environment: {},
      harnessCommit: "a".repeat(40),
      preflight: {
        checks: [],
        errors: [],
        availableSlugs: new Set([cell.slug]),
        contextWindows: new Map([[cell.slug, 64_000]]),
        providerScopes: new Map(),
        raw: {
          models: { headers: {}, responseText: "{}", status: 200 },
        },
      },
      runDirectory: directory,
      runId: name,
      target,
      temporaryRoot,
    });
    run.clientChecks.set("claude-cli", Promise.resolve({}));
    const result = await run.execute(cell);
    assert.equal(result.blocked, false);
    assert.deepEqual(
      await readdir(temporaryRoot),
      [],
      "client home must be deleted before reading evidence",
    );
    const source = await readFile(join(directory, "attempts.jsonl"), "utf8");
    return {
      row: JSON.parse(source.trim()) as AttemptRow,
      source,
    };
  };
  try {
    const failed = await execute("mock-failure", false, true);
    assert.equal(failed.row.classification, "client_execution_failure");
    assert.equal(failed.row.boundary, "client_pre_dispatch");
    assert.ok(
      failed.row.client_compaction_diagnostics,
      "failed mock attempt must persist captured diagnostics",
    );
    const snapshots = fixtureValue(
      failed.row.client_compaction_diagnostics,
    ).snapshots;
    assert.deepEqual(
      snapshots.map(({ phase }) => phase.kind),
      ["seed", "failure"],
    );
    assert.deepEqual(
      snapshots[0].files[0].records.map(({ type }) => type),
      ["user"],
      "seed snapshot must precede resume writing its row",
    );
    assert.deepEqual(
      snapshots[1].files[0].records.map(({ type }) => type),
      ["user", "assistant"],
    );
    assert.ok(!failed.source.includes("PRIVATE_SEED_BODY"));
    assert.ok(!failed.source.includes("PRIVATE_RESUME_BODY"));
    const successful = await execute("mock-success", true, true);
    assert.equal(successful.row.classification, "pass");
    assert.equal(
      Object.hasOwn(successful.row, "client_compaction_diagnostics"),
      false,
    );
    const disabledRuns: readonly [string, boolean | undefined][] = [
      ["live-default", undefined],
      ["record-disabled", false],
    ];
    for (const [name, flag] of disabledRuns) {
      const disabled = await execute(name, false, flag);
      assert.equal(disabled.row.classification, failed.row.classification);
      assert.equal(disabled.row.boundary, failed.row.boundary);
      assert.equal(disabled.row.reason, failed.row.reason);
      assert.equal(
        Object.hasOwn(disabled.row, "client_compaction_diagnostics"),
        false,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
