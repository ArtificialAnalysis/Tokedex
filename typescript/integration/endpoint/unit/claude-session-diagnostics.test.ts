import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import {
  attachClaudeCompactionDiagnostics,
  captureClaudeSessionMetadata,
  claudeCompactionDiagnostics,
} from "../clients/claude-session-diagnostics.ts";

const SESSION = "11111111-1111-4111-8111-111111111111";
const ROOT = "22222222-2222-4222-8222-222222222222";
const CHILD = "33333333-3333-4333-8333-333333333333";
const MISSING_PARENT = "44444444-4444-4444-8444-444444444444";

test("Claude metadata capture is bounded, whitelist-only, and content-safe", async () => {
  const home = await mkdtemp(join(tmpdir(), "aa-router-claude-diagnostic-"));
  const project = join(home, "claude", "projects", "session");
  await mkdir(project, { recursive: true });
  const secret = "never-persist-this-secret";
  await writeFile(
    join(project, "session.jsonl"),
    [
      JSON.stringify({
        type: "user",
        uuid: ROOT,
        sessionId: SESSION,
        message: { content: secret },
      }),
      "{malformed",
      "null",
      JSON.stringify({
        type: "assistant",
        uuid: CHILD,
        parentUuid: MISSING_PARENT,
        sessionId: SESSION,
        message: { content: "answer" },
        compactMetadata: { source: "internal" },
      }),
      JSON.stringify({
        type: "queue-operation",
        uuid: "44444444-4444-4444-8444-444444444444",
        sessionId: SESSION,
        message: { content: secret },
      }),
    ].join("\n"),
  );
  const snapshot = await captureClaudeSessionMetadata({
    home,
    phase: { kind: "seed", seed_index: 0 },
    sessionId: SESSION,
  });
  assert.equal(snapshot.scan.parse_failures, 1);
  assert.equal(snapshot.files.length, 1);
  assert.deepEqual(
    snapshot.files[0].records.map((record) => record.type),
    ["user", "assistant"],
  );
  assert.equal(snapshot.files[0].records[1].parent_uuid, MISSING_PARENT);
  assert.equal(snapshot.files[0].records[1].compact_metadata, true);
  assert.equal(JSON.stringify(snapshot).includes(secret), false);
  assert.equal(snapshot.limits.max_file_bytes, 512 * 1024);
});

test("diagnostics attachment never changes an original frozen failure", () => {
  const error = Object.freeze(new Error("primary client failure"));
  attachClaudeCompactionDiagnostics(error, {
    schema: "aa-router.claude-compaction-diagnostics/v1",
    snapshots: [],
  });
  assert.equal(error.message, "primary client failure");
  assert.deepEqual(claudeCompactionDiagnostics(error), {
    schema: "aa-router.claude-compaction-diagnostics/v1",
    snapshots: [],
  });
});

test("Claude metadata capture reports a bounded truncated snapshot", async () => {
  const home = await mkdtemp(join(tmpdir(), "aa-router-claude-diagnostic-"));
  const project = join(home, "claude", "projects", "session");
  await mkdir(project, { recursive: true });
  await writeFile(
    join(project, "session.jsonl"),
    [
      JSON.stringify({
        type: "queue-operation",
        uuid: "44444444-4444-4444-8444-444444444444",
        sessionId: SESSION,
        message: { content: "x".repeat(31 * 1024) },
      }),
      JSON.stringify({
        type: "user",
        uuid: ROOT,
        sessionId: SESSION,
        message: { content: "x".repeat(31 * 1024) },
      }),
      JSON.stringify({
        type: "attachment",
        uuid: "55555555-5555-4555-8555-555555555555",
        sessionId: SESSION,
      }),
      JSON.stringify({
        type: "assistant",
        uuid: CHILD,
        parentUuid: ROOT,
        sessionId: SESSION,
        message: { content: "answer" },
      }),
      "x".repeat(520 * 1024),
    ].join("\n"),
  );
  const snapshot = await captureClaudeSessionMetadata({
    home,
    phase: { kind: "failure" },
    sessionId: SESSION,
  });
  assert.equal(snapshot.files[0].truncated, true);
  assert.equal(snapshot.files[0].captured_byte_length, 512 * 1024);
  assert.deepEqual(
    snapshot.files[0].records.map((record) => record.type),
    ["user", "attachment", "assistant"],
  );
});
