import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import {
  clientPrerequisiteFailed,
  seedAttempt,
  shouldReseed,
} from "../clients/claude-seed.ts";
import type { ClaudeSessionSnapshot } from "../clients/claude-session-diagnostics.ts";
import { executeCell } from "../clients/index.ts";
import { buildMatrix } from "../matrix/cells.ts";
import { errorDetails, failureProviderDispatch } from "../report/classify.ts";
import { failureClassification } from "../run/run.ts";
import { fixtureValue } from "./fixture-values.ts";

type Seed = {
  is_error: boolean;
  num_turns: number;
  duration_api_ms: number;
  persists: boolean;
  exits?: number;
  /** The client leaves no session directory, so the transcript cannot be read. */
  unreadable?: boolean;
  /** Extra non-conversation rows the seed writes to its transcript. */
  metadataRows?: number;
  /** The seed writes a row that is not JSON. */
  garbledRow?: boolean;
  /** The seed persists only its answer, with no user turn. */
  answerOnly?: boolean;
};

const SERVED_EMPTY: Seed = {
  duration_api_ms: 120,
  is_error: false,
  num_turns: 1,
  persists: false,
};

/**
 * A fake Claude Code whose seed turns follow `seeds` in order (the last
 * repeats), and whose resume fails as the real client does: "No conversation
 * found" when the session holds no conversation, a tool-turn failure
 * otherwise. Every invocation is logged.
 */
async function fakeClaude(root: string, seeds: readonly Seed[]) {
  const client = join(root, "fake-claude.mjs");
  const log = join(root, "invocations.log");
  await writeFile(log, "");
  await writeFile(
    client,
    `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
const seeds = ${JSON.stringify(seeds)};
const log = ${JSON.stringify(log)};
const args = process.argv.slice(2);
const seeding = args.includes("--session-id");
const session = args[args.indexOf(seeding ? "--session-id" : "--resume") + 1];
appendFileSync(log, (seeding ? "seed" : "resume") + "\\n");
const directory = join(process.env.CLAUDE_CONFIG_DIR, "projects", "fixture");
const transcript = join(directory, session + ".jsonl");
if (seeding) {
  const attempt = readFileSync(log, "utf8").split("\\n").filter((line) => line === "seed").length - 1;
  const seed = seeds[Math.min(attempt, seeds.length - 1)];
  if (!seed.unreadable) {
    mkdirSync(directory, { recursive: true });
    appendFileSync(transcript, JSON.stringify({ type: "queue-operation", sessionId: session }) + "\\n");
    for (let row = 0; row < (seed.metadataRows ?? 0); row++) {
      appendFileSync(transcript, JSON.stringify({ type: "queue-operation", sessionId: session }) + "\\n");
    }
    if (seed.garbledRow) appendFileSync(transcript, "{not json\\n");
  }
  if (seed.answerOnly) {
    appendFileSync(transcript, JSON.stringify({ type: "assistant", uuid: "22222222-2222-4222-8222-222222222222", sessionId: session, message: { content: "seed answer" } }) + "\\n");
  }
  if (seed.persists) {
    appendFileSync(transcript, JSON.stringify({ type: "user", uuid: "11111111-1111-4111-8111-111111111111", sessionId: session, message: { content: "seed" } }) + "\\n");
  }
  console.log(JSON.stringify({ type: "result", is_error: seed.is_error, num_turns: seed.num_turns, duration_api_ms: seed.duration_api_ms }));
  process.exit(seed.exits ?? 0);
}
const persisted = existsSync(transcript) && readFileSync(transcript, "utf8").includes('"type":"user"');
console.log(JSON.stringify(persisted
  ? { type: "result", is_error: true, num_turns: 1, duration_api_ms: 50, errors: ["the tool turn failed"] }
  : { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, duration_api_ms: 0, errors: ["No conversation found with session ID: " + session] }));
process.exit(1);
`,
  );
  await chmod(client, 0o700);
  return { client, log };
}

async function runSeeds(seeds: readonly Seed[]) {
  const root = await mkdtemp(join(tmpdir(), "aa-router-claude-seed-"));
  try {
    const { client, log } = await fakeClaude(root, seeds);
    const cell = fixtureValue(
      (await buildMatrix()).find(
        (candidate) =>
          candidate.client === "claude-cli" &&
          candidate.fidelity === "strict" &&
          candidate.scenario === "agent-native-compaction" &&
          candidate.static_limitation === undefined,
      ),
    );
    let failure: unknown;
    try {
      await executeCell(cell, {
        apiKey: "test-key",
        baseUrl: "http://127.0.0.1:8787",
        claudeBin: client,
        codexBin: "codex",
        compactionSeedRepetitions: { "claude-cli": [1] },
        contextWindow: 64_000,
        copilotBin: "copilot",
        requestHeaders: { authorization: "Bearer test-key" },
        stirrupPython: "python",
        temporaryRoot: root,
      });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof Error, "the fake client never completes");
    const details = errorDetails(failure);
    return {
      calls: (await readFile(log, "utf8")).split("\n").filter(Boolean),
      classification: failureClassification(
        details,
        failureProviderDispatch(undefined, details),
      ),
      evidence: fixtureValue(details.clientSeed),
      message: failure.message,
    };
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

test("a served seed that persists no conversation is re-seeded twice, then named the client's prerequisite", async () => {
  const run = await runSeeds([SERVED_EMPTY]);
  // Only the seed repeats; the judged resume runs once.
  assert.deepEqual(run.calls, ["seed", "seed", "seed", "resume"]);
  assert.equal(run.evidence.reseeds, 2);
  assert.deepEqual(
    run.evidence.attempts.map((attempt) => attempt.conversation_records),
    [0, 0, 0],
  );
  assert.deepEqual(run.evidence.attempts[0], {
    conversation_records: 0,
    duration_api_ms: 120,
    is_error: false,
    num_turns: 1,
    transcript_complete: true,
    transcript_read_failures: 0,
    user_records: 0,
  });
  assert.equal(run.classification, "client_prerequisite_failure");
});

test("a re-seed that persists the conversation resumes, and the resume is judged as usual", async () => {
  const run = await runSeeds([
    SERVED_EMPTY,
    { ...SERVED_EMPTY, persists: true },
  ]);
  assert.deepEqual(run.calls, ["seed", "seed", "resume"]);
  assert.equal(run.evidence.reseeds, 1);
  assert.equal(run.evidence.attempts.at(-1)?.conversation_records, 1);
  assert.notEqual(run.classification, "client_prerequisite_failure");
});

test("a seed the gateway did not serve is the lane's failure: never re-seeded, never the client's", async () => {
  // No turn and no API time: the seed never reached a served answer.
  const unserved = await runSeeds([
    { duration_api_ms: 0, is_error: false, num_turns: 0, persists: false },
  ]);
  assert.deepEqual(unserved.calls, ["seed", "resume"]);
  assert.equal(unserved.evidence.reseeds, 0);
  assert.notEqual(unserved.classification, "client_prerequisite_failure");
  // A seed that reported an error stops before any resume.
  const failed = await runSeeds([
    { duration_api_ms: 10, is_error: true, num_turns: 1, persists: false },
  ]);
  assert.deepEqual(failed.calls, ["seed"]);
  assert.equal(failed.evidence.reseeds, 0);
  assert.equal(
    failed.message,
    "Claude Code context-filling turn did not create a resumable session",
  );
  assert.notEqual(failed.classification, "client_prerequisite_failure");
});

test("a seed the client ran but could not complete is recorded, and stops before any resume", async () => {
  const run = await runSeeds([
    {
      duration_api_ms: 0,
      exits: 1,
      is_error: true,
      num_turns: 0,
      persists: false,
    },
  ]);
  assert.deepEqual(run.calls, ["seed"]);
  assert.deepEqual(run.evidence, {
    attempts: [
      {
        conversation_records: 0,
        duration_api_ms: 0,
        is_error: true,
        num_turns: 0,
        transcript_complete: true,
        transcript_read_failures: 0,
        user_records: 0,
      },
    ],
    reseeds: 0,
  });
  assert.match(run.message, /failed \(exit 1\)/u);
  assert.notEqual(run.classification, "client_prerequisite_failure");
});

test("a seed is judged empty only on a complete scan", () => {
  const events = [
    { type: "result", is_error: false, num_turns: 1, duration_api_ms: 120 },
  ];
  const file = {
    byte_length: 64,
    captured_byte_length: 64,
    truncated: false,
    short_read: false,
    records: [],
  };
  const snapshot = (
    scan: Partial<ClaudeSessionSnapshot["scan"]>,
    files = [file],
  ): ClaudeSessionSnapshot => ({
    schema: "aa-router.claude-session-metadata/v1",
    phase: { kind: "seed", seed_index: 0 },
    limits: {
      max_files: 4,
      max_rows: 32,
      max_file_bytes: 524_288,
      max_directories: 8,
      max_directory_entries: 24,
      max_depth: 4,
    },
    scan: {
      files_read: files.length,
      rows_read: 1,
      parse_failures: 0,
      read_failures: 0,
      ...scan,
    },
    files,
  });
  const judged = (transcript: ClaudeSessionSnapshot) => {
    const evidence = {
      attempts: [seedAttempt(events, transcript)],
      reseeds: 0,
    };
    return {
      reseed: shouldReseed(evidence),
      prerequisite: clientPrerequisiteFailed(
        evidence,
        "No conversation found with session ID: s",
      ),
    };
  };
  assert.deepEqual(judged(snapshot({})), { reseed: true, prerequisite: true });
  for (const [label, transcript] of [
    ["a parse failure", snapshot({ parse_failures: 1 })],
    ["a read failure", snapshot({ read_failures: 1 })],
    ["the row limit", snapshot({ row_limit_reached: true })],
    ["the file limit", snapshot({ file_limit_reached: true })],
    ["the directory limit", snapshot({ directory_limit_reached: true })],
    [
      "the directory entry limit",
      snapshot({ directory_entry_limit_reached: true }),
    ],
    [
      "a truncated file",
      snapshot({}, [
        {
          ...file,
          byte_length: 600_000,
          captured_byte_length: 524_288,
          truncated: true,
        },
      ]),
    ],
    [
      "a short read",
      snapshot({}, [
        {
          ...file,
          captured_byte_length: 32,
          truncated: true,
          short_read: true,
        },
      ]),
    ],
  ] as const) {
    assert.deepEqual(
      judged(transcript),
      { reseed: false, prerequisite: false },
      label,
    );
  }
});
